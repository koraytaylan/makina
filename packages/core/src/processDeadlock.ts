/**
 * Deadlock detection over Linux `/proc`, with no time bound. A process is deadlocked when every one of its threads is
 * blocked in an untimed wait on a process-private futex and no thread ran between two looks. A private futex is woken
 * only by a thread of the same process, so once every thread waits on one with no timeout and none of them runs,
 * nothing can wake any of them: the process will never progress, however long it is left. Waiting on a child, a pipe,
 * a socket, a timer or a timed lock is never judged, and neither is a thread the host cannot read, so a slow or idle
 * process is never taken for a deadlocked one.
 *
 * A thread's system call is readable only with ptrace access to it. A role's sandboxed shell runs in a user namespace
 * the host owns, so the host can read it; a process outside any sandbox may be unreadable, and is then never judged.
 *
 * Only Linux shows a thread's system call. Elsewhere, macOS included, the watch never looks: it does no work, finds
 * nothing and reports nothing, so a role's turn waits there as it would with no deadlock.
 */

import { constants } from "node:fs"
import { open, readdir, readFile, readlink } from "node:fs/promises"
import { join } from "node:path"
import process from "node:process"
import { excerpt } from "./excerpt.ts"
import { type HostPlatform, hasLinuxKernel, hostPlatform } from "./hostPlatform.ts"
import { killProcess, matchingProcesses, type ProcessMatch } from "./runProcessReap.ts"
import { forEachSequentially } from "./sequential.ts"

const PROC_ROOT = "/proc"

/** The `futex` system call number of each architecture the detector knows; any other is never judged. */
const FUTEX_SYSCALLS: Readonly<Partial<Record<NodeJS.Architecture, number>>> = {
  x64: 202,
  arm64: 98,
}

/**
 * The flag of a futex operation on a futex no other process can wake. The command is the operation's value below
 * it; the flags above it (the clock) never change what the call waits on.
 */
const FUTEX_PRIVATE_FLAG = 0x80

/** Futex commands that block until another thread wakes the waiter, by their Linux names and numbers. */
const BLOCKING_FUTEX_COMMANDS: ReadonlySet<number> = new Set(
  Object.values({ wait: 0, lockPi: 6, waitBitset: 9, waitRequeuePi: 11, lockPi2: 13 }),
)

/** A `/proc/<pid>/task/<tid>/syscall` line's fields: the call number, then its arguments and program counter. */
const SYSCALL_FIELDS = { number: 0, address: 1, operation: 2, timeout: 4, pc: 8 } as const

/** Base of the arguments `/proc` prints in hexadecimal. */
const HEXADECIMAL = 16

/** Bound on the command line a report quotes. */
const MAX_COMMAND_CHARACTERS = 300

/** In `/proc/<pid>/task/<tid>/stat` after `)`, zero-based field indices of user and system CPU time. */
const STAT_FIELDS = { utime: 11, stime: 12 } as const

const VOLUNTARY_SWITCHES = /^voluntary_ctxt_switches:\s*(?<count>\d+)/mu
const NONVOLUNTARY_SWITCHES = /^nonvoluntary_ctxt_switches:\s*(?<count>\d+)/mu
const DIGITS = /^\d+$/u
const WHITESPACE = /\s+/u

/** A process every thread of which waits for good. */
interface DeadlockedProcess {
  readonly pid: number
  /** How many threads it has, all of them blocked. */
  readonly threads: number
  /** Its command line, bounded. */
  readonly command: string
}

/**
 * Whether a thread's `/proc/<pid>/task/<tid>/syscall` line shows an untimed wait on a private futex: the call number
 * is `futex`, its operation is private and blocking, and its timeout argument is null.
 */
function waitsForGood(line: string, futex: number): boolean {
  const fields = line.trim().split(" ")
  if (Number(fields[SYSCALL_FIELDS.number]) !== futex) {
    return false
  }
  const operation = Number.parseInt(fields[SYSCALL_FIELDS.operation] ?? "", HEXADECIMAL)
  const timeout = fields[SYSCALL_FIELDS.timeout]
  if (Number.isNaN(operation) || timeout === undefined || Number(timeout) !== 0) {
    return false
  }
  const privateFutex = Math.floor(operation / FUTEX_PRIVATE_FLAG) % 2 === 1
  return privateFutex && BLOCKING_FUTEX_COMMANDS.has(operation % FUTEX_PRIVATE_FLAG)
}

/**
 * Wait address and program counter of a blocked `syscall` line when it waits for good, or undefined.
 */
function waitLocation(line: string, futex: number): { uaddr: string; pc: string } | undefined {
  if (!waitsForGood(line, futex)) {
    return undefined
  }
  const fields = line.trim().split(" ")
  const uaddr = fields[SYSCALL_FIELDS.address]
  const pc = fields[SYSCALL_FIELDS.pc]
  if (!(uaddr && pc)) {
    return undefined
  }
  return { uaddr, pc }
}

/**
 * Context-switch counts from `/proc/<pid>/task/<tid>/status` (maintained regardless of `sched_schedstats`),
 * or undefined when missing or unreadable.
 */
function contextSwitchCounts(
  statusText: string,
): { voluntary: string; nonvoluntary: string } | undefined {
  const voluntary = VOLUNTARY_SWITCHES.exec(statusText)?.groups?.count
  const nonvoluntary = NONVOLUNTARY_SWITCHES.exec(statusText)?.groups?.count
  if (voluntary === undefined || nonvoluntary === undefined) {
    return undefined
  }
  return { voluntary, nonvoluntary }
}

/**
 * User and system CPU ticks from `/proc/<pid>/task/<tid>/stat`, handling thread names containing spaces or `)`.
 */
function threadCpuTicks(statText: string): { utime: string; stime: string } | undefined {
  const close = statText.lastIndexOf(")")
  if (close === -1) {
    return undefined
  }
  const fields = statText
    .slice(close + 1)
    .trim()
    .split(WHITESPACE)
  const utime = fields[STAT_FIELDS.utime]
  const stime = fields[STAT_FIELDS.stime]
  if (!(utime && stime && DIGITS.test(utime) && DIGITS.test(stime))) {
    return undefined
  }
  return { utime, stime }
}

/**
 * Pure per-thread deadlock fingerprint combining wait address/PC, voluntary/nonvoluntary context switches,
 * and CPU ticks so `schedstat` being disabled (`"0 0 0"`) never causes false positives.
 */
function threadProgressFingerprint(thread: {
  readonly tid: string
  readonly syscallLine: string
  readonly statusText: string
  readonly statText: string
  readonly futex: number
}): string | undefined {
  const { tid, syscallLine, statusText, statText, futex } = thread
  const location = waitLocation(syscallLine, futex)
  const switches = contextSwitchCounts(statusText)
  const cpu = threadCpuTicks(statText)
  if (location === undefined || switches === undefined || cpu === undefined) {
    return undefined
  }
  return `${tid}:${location.uaddr}:${location.pc}:${switches.voluntary}:${switches.nonvoluntary}:${cpu.utime}:${cpu.stime}`
}

/**
 * A fingerprint of `pid` when every one of its threads waits for good, or undefined when any thread runs, waits on
 * something else, or cannot be read. Two equal fingerprints prove no thread woke or spent CPU time in between.
 */
async function blockedFingerprint(pid: number, futex: number): Promise<string | undefined> {
  const tasks = join(PROC_ROOT, String(pid), "task")
  try {
    const threads = (await readdir(tasks)).sort()
    const parts = await Promise.all(
      threads.map(async (tid) => {
        const dir = join(tasks, tid)
        const [syscallLine, statusText, statText] = await Promise.all([
          readFile(join(dir, "syscall"), "utf8"),
          readFile(join(dir, "status"), "utf8"),
          readFile(join(dir, "stat"), "utf8"),
        ])
        return threadProgressFingerprint({ tid, syscallLine, statusText, statText, futex })
      }),
    )
    if (parts.length === 0 || parts.includes(undefined)) {
      return undefined
    }
    return parts.join(" ")
  } catch {
    return undefined
  }
}

/** The command line of `pid`, bounded, or its pid alone when it cannot be read. */
async function commandLine(pid: number): Promise<string> {
  try {
    const words = (await readFile(join(PROC_ROOT, String(pid), "cmdline"), "utf8"))
      .split("\0")
      .filter((word) => word !== "")
    return excerpt(words.join(" "), MAX_COMMAND_CHARACTERS)
  } catch {
    return `pid ${pid}`
  }
}

/** Looks at the processes of one unit of work, remembering what the previous look saw. */
interface DeadlockWatch {
  /** The processes that waited for good, with no thread running, at this look and the previous one. */
  readonly look: () => Promise<DeadlockedProcess[]>
}

/**
 * The `futex` call number the detector judges on `platform` and `arch`, or undefined where it never looks: a
 * system without a Linux kernel, or an architecture it does not know.
 */
function futexSyscall(platform: HostPlatform, arch: NodeJS.Architecture): number | undefined {
  if (!hasLinuxKernel(platform)) {
    return undefined
  }
  return FUTEX_SYSCALLS[arch]
}

/** A watch over the live processes `match` places in a unit of work; where it never looks it never finds one. */
function deadlockWatch(match: ProcessMatch, self: number = process.pid): DeadlockWatch {
  const futex = futexSyscall(hostPlatform(), process.arch)
  let previous = new Map<number, string>()
  return {
    async look() {
      if (futex === undefined) {
        return []
      }
      const current = new Map<number, string>()
      const found: DeadlockedProcess[] = []
      await forEachSequentially(await matchingProcesses(match, self), async (pid) => {
        const fingerprint = await blockedFingerprint(pid, futex)
        if (fingerprint === undefined) {
          return
        }
        current.set(pid, fingerprint)
        if (previous.get(pid) === fingerprint) {
          found.push({
            pid,
            threads: fingerprint.split(" ").length,
            command: await commandLine(pid),
          })
        }
      })
      previous = current
      return found
    },
  }
}

/** The prefix that names the host as the writer of a note in another process's output. */
const NOTE_PREFIX = "makina: "

/** What the host reports of a deadlocked process it killed; its note in the process's output carries the prefix. */
function deadlockReport(found: DeadlockedProcess): string {
  return (
    `the host killed process ${found.pid} (${found.command}): all ${found.threads} of its threads were ` +
    "blocked waiting on locks only its own threads could release, and none of them ran between two looks, so it " +
    "was deadlocked and could never finish. Running it again deadlocks again unless the cause changes."
  )
}

/** Open flags for a note appended to an output the process holds: never truncating, blocking or adopting a tty. */
const NOTE_OPEN_FLAGS =
  constants.O_WRONLY + constants.O_APPEND + constants.O_NONBLOCK + constants.O_NOCTTY

/**
 * Append `note` to each distinct output (`stdout`, `stderr`) of `pid`, where whoever waits on the process reads it.
 * An output that is closed, a socket or full is skipped: the note is a courtesy, the kill does not depend on it.
 */
async function appendToOutputs(pid: number, note: string): Promise<void> {
  const seen = new Set<string>()
  await forEachSequentially(["1", "2"], async (descriptor) => {
    const path = join(PROC_ROOT, String(pid), "fd", descriptor)
    try {
      const target = await readlink(path)
      if (seen.has(target)) {
        return
      }
      seen.add(target)
      const handle = await open(path, NOTE_OPEN_FLAGS)
      try {
        await handle.write(`\n${note}\n`)
      } finally {
        await handle.close()
      }
    } catch {
      // Unwritable output: the kill still ends the wait.
    }
  })
}

/**
 * Tell the deadlocked process's readers why it ends, then kill it. Returns the host's report of it, or of the kill's
 * failure.
 */
async function stopDeadlocked(found: DeadlockedProcess): Promise<string> {
  const report = deadlockReport(found)
  await appendToOutputs(found.pid, `${NOTE_PREFIX}${report}`)
  const failure = killProcess(found.pid)
  if (failure !== undefined) {
    return `process ${found.pid} (${found.command}) is deadlocked, but could not be killed: ${failure}`
  }
  return report
}

export type { DeadlockedProcess, DeadlockWatch }
export {
  contextSwitchCounts,
  deadlockWatch,
  futexSyscall,
  stopDeadlocked,
  threadCpuTicks,
  threadProgressFingerprint,
  waitsForGood,
}

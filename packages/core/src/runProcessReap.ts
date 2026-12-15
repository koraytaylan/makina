/**
 * The host's sweep of leftover processes. A role's background shell, a gate's daemon or a `wrangler dev` started by
 * a run can outlive every process group and sandbox the host tracks: a role's shell is a child of the main session,
 * and a daemonized server escapes its gate's group. The host therefore kills, by identity rather than by group, every
 * live process that belongs to a unit of work it is ending: either its working directory lies inside the unit's
 * directory, or its environment carries the unit's own variable (a role's private `TMPDIR`), which survives a `cd`,
 * `setsid` or daemonizing. The sweep rescans until none is left.
 *
 * Linux `/proc` shows both: each process's working directory and its environment. macOS shows only the working
 * directory, through `lsof` (lsofDirectories.ts), and only of this user's processes: `ps` there prints no
 * process's environment, its own user's included. On macOS a sweep by directory is therefore complete, and a sweep
 * by variable reports itself as not done, killing nothing. Any other platform reports every sweep as not done.
 * A sweep never guesses: a process of this user that it cannot read is never taken for one of the unit's, and the
 * sweep reports itself as not done. A process that ended before it was read is absent, and one of another user, as
 * `/proc/<pid>/status` names it or, where `/proc` hides that, as a refused signal 0 shows, is outside the sweep, as
 * on macOS: this user's signal could not reach it.
 */

import { readdir, readFile, readlink } from "node:fs/promises"
import { join, sep } from "node:path"
import process from "node:process"
import { countOf } from "./countText.ts"
import { errorCode, errorMessage } from "./errorMessage.ts"
import { canonicalPath } from "./fsCanonicalPath.ts"
import { hostPlatform } from "./hostPlatform.ts"
import { isPlainLsofPath, workingDirectories } from "./lsofDirectories.ts"
import { mapBounded } from "./sequential.ts"

const PROC_ROOT = "/proc"
/** The suffix `/proc/<pid>/cwd` carries once the directory was removed. */
const DELETED_SUFFIX = " (deleted)"
const ALL_DIGITS = /^\d+$/u
/** Rescans after each kill: a killed process can leave children that the next scan finds. */
const MAX_SWEEP_ROUNDS = 5
const SWEEP_PAUSE_MS = 200
const PROCESS_GONE_CODE = "ESRCH"
/** The answers of a `/proc` read of a process that ended before it was read. */
const ENDED_PROCESS_CODES: ReadonlySet<string> = new Set(["ENOENT", PROCESS_GONE_CODE])
/** The answers of a `/proc` read the kernel does not let this user make. */
const REFUSED_READ_CODES: ReadonlySet<string> = new Set(["EACCES", "EPERM"])
const SIGNAL_REFUSED_CODE = "EPERM"
/** The real user id in `/proc/<pid>/status`, which every user may read where `/proc` is mounted without `hidepid`. */
const STATUS_REAL_UID = /^Uid:\s+(?<uid>\d+)\s/mu
/** The byte that separates the entries of `/proc/<pid>/environ`. */
const ENVIRONMENT_SEPARATOR = "\0"

/**
 * What a sweep kills. A process matches when it lies in `directory` or carries `variable` in its environment; a
 * unit of work sets at least one of the two.
 */
interface ProcessMatch {
  /** A directory: processes whose working directory is it or lies beneath it. */
  readonly directory?: string
  /** A variable: processes whose environment holds exactly `name=value`. */
  readonly variable?: { readonly name: string; readonly value: string }
}

/** What one sweep found and did. */
interface ReapResult {
  /** Processes the sweep signalled, summed over every round. */
  readonly killed: number
  /**
   * Pids the last scan still found under the match. A scan that could not finish finds none, and one that could not
   * read a process of this user does not count it: either reports through `log` that the sweep was not done.
   */
  readonly survivors: readonly number[]
}

/** What one scan saw: the pids in the unit, and why each process of this user it could not read was not read. */
interface ProcessScan {
  readonly found: readonly number[]
  readonly unread: readonly string[]
}

/**
 * Whether process `pid` is another user's, from the real user id `/proc/<pid>/status` names; undefined once it ended.
 * A `/proc` mounted with `hidepid` refuses that read for another user's process, and for a process of this user that
 * cannot be dumped alike; then the process is another user's exactly when this user's signal could not reach it.
 */
async function anotherUsers(pid: number): Promise<boolean | undefined> {
  let status: string
  try {
    status = await readFile(join(PROC_ROOT, String(pid), "status"), "utf8")
  } catch (error) {
    const code = errorCode(error)
    if (ENDED_PROCESS_CODES.has(code)) {
      return undefined
    }
    if (REFUSED_READ_CODES.has(code)) {
      return unsignallable(pid)
    }
    throw new Error(`process ${pid} could not be read: ${errorMessage(error)}`, { cause: error })
  }
  const uid = STATUS_REAL_UID.exec(status)?.groups?.uid
  if (uid === undefined) {
    throw new Error(`process ${pid} has no real user id in its status`)
  }
  return Number(uid) !== process.getuid?.()
}

/**
 * Whether this user's signal cannot reach process `pid`, probed with signal 0; undefined once it ended. Only a refused
 * signal says so: any other failure answers false, which keeps the process counted as this user's.
 */
function unsignallable(pid: number): boolean | undefined {
  try {
    process.kill(pid, 0)
    return false
  } catch (error) {
    if (errorCode(error) === PROCESS_GONE_CODE) {
      return undefined
    }
    return errorCode(error) === SIGNAL_REFUSED_CODE
  }
}

type ProcessEntryRead<T> = { kind: "ok"; value: T } | { kind: "unavailable" }

/**
 * `read` of a `/proc` entry of process `pid`, or `{ kind: "unavailable" }` when the process ended first or is
 * another user's, whose entries the kernel does not show this user. A refused read of this user's own process,
 * or any other failure, throws.
 */
async function readOwnProcessEntry<T>(
  pid: number,
  read: () => Promise<T>,
): Promise<ProcessEntryRead<T>> {
  try {
    return { kind: "ok", value: await read() }
  } catch (error) {
    const code = errorCode(error)
    if (
      ENDED_PROCESS_CODES.has(code) ||
      (REFUSED_READ_CODES.has(code) && (await anotherUsers(pid)) !== false)
    ) {
      return { kind: "unavailable" }
    }
    throw new Error(`process ${pid} could not be read: ${errorMessage(error)}`, { cause: error })
  }
}

/** The directory a process runs in, as `/proc` reports it, without the removed-directory suffix. */
async function workingDirectory(pid: number): Promise<ProcessEntryRead<string>> {
  const cwd = await readOwnProcessEntry(pid, () => readlink(join(PROC_ROOT, String(pid), "cwd")))
  if (cwd.kind === "unavailable") {
    return cwd
  }
  if (cwd.value.endsWith(DELETED_SUFFIX)) {
    return { kind: "ok", value: cwd.value.slice(0, -DELETED_SUFFIX.length) }
  }
  return cwd
}

/** The environment entries of a process; none once it ended or when it is another user's. */
async function environmentEntries(pid: number): Promise<readonly string[]> {
  const text = await readOwnProcessEntry(pid, () =>
    readFile(join(PROC_ROOT, String(pid), "environ"), "utf8"),
  )
  if (text.kind === "unavailable") {
    return []
  }
  return text.value.split(ENVIRONMENT_SEPARATOR)
}

/** Whether a working directory is `root` or lies beneath it. */
function liesIn(directory: string, root: string): boolean {
  return directory === root || directory.startsWith(`${root}${sep}`)
}

/** Whether a process's directory or environment places it in `match`; a process of this user it cannot read throws. */
async function matches(
  pid: number,
  match: ProcessMatch,
  root: string | undefined,
): Promise<boolean> {
  if (root !== undefined) {
    const directory = await workingDirectory(pid)
    if (directory.kind === "unavailable") {
      return false
    }
    if (liesIn(directory.value, root)) {
      return true
    }
  }
  if (match.variable !== undefined) {
    const entry = `${match.variable.name}=${match.variable.value}`
    return (await environmentEntries(pid)).includes(entry)
  }
  return false
}

/**
 * Live pids of this user, other than `self`, that `match` places in the unit, from what macOS shows: their working
 * directories. A match by variable cannot be seen there, so it is refused rather than answered as none.
 */
async function macProcessesMatching(
  match: ProcessMatch,
  root: string | undefined,
  self: number,
): Promise<ProcessScan> {
  if (match.variable !== undefined) {
    throw new Error(
      `macOS shows no process's environment, so the processes carrying ${match.variable.name} cannot be found`,
    )
  }
  if (root === undefined) {
    return { found: [], unread: [] }
  }
  if (!isPlainLsofPath(root)) {
    throw new Error(
      `lsof cannot name ${root} exactly, so the processes working in it cannot be found`,
    )
  }
  const directories = await workingDirectories()
  const found = [...directories]
    .filter(([pid, directory]) => pid !== self && liesIn(directory, root))
    .map(([pid]) => pid)
  return { found, unread: [] }
}

/**
 * Live pids, other than `self`, that `match` places in the unit, and the processes of this user it could not read,
 * which neither stop the scan of the others nor count as outside the unit.
 */
/** Maximum concurrent `/proc/<pid>` reads during a process sweep so FD usage stays bounded. */
const PROC_SCAN_CONCURRENCY = 32

async function processesMatching(
  match: ProcessMatch,
  root: string | undefined,
  self: number,
): Promise<ProcessScan> {
  if (hostPlatform() === "macos") {
    return macProcessesMatching(match, root, self)
  }
  const pids = (await readdir(PROC_ROOT))
    .filter((entry) => ALL_DIGITS.test(entry))
    .map(Number)
    .filter((pid) => pid !== self)
  const reads = await mapBounded(pids, PROC_SCAN_CONCURRENCY, async (pid) => {
    try {
      return { status: "fulfilled" as const, value: await matches(pid, match, root) }
    } catch (reason) {
      return { status: "rejected" as const, reason }
    }
  })
  return {
    found: pids.filter((_, index) => {
      const read = reads[index]
      return read?.status === "fulfilled" && read.value
    }),
    unread: reads
      .filter((read): read is PromiseRejectedResult => read.status === "rejected")
      .map((read) => errorMessage(read.reason)),
  }
}

/** What one sweep scans for and reports to. */
interface SweepScan {
  readonly match: ProcessMatch
  readonly root: string | undefined
  readonly self: number
  readonly log: (message: string) => void
}

/** SIGKILL one pid; a pid already gone is success, any other failure is returned as a message. */
function killProcess(pid: number): string | undefined {
  try {
    process.kill(pid, "SIGKILL")
  } catch (error) {
    if (errorCode(error) !== PROCESS_GONE_CODE) {
      return errorMessage(error)
    }
  }
  return undefined
}

function pause(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds))
}

/**
 * One scan of the unit's processes and the kill of each one found, then a rescan after a pause, up to
 * {@link MAX_SWEEP_ROUNDS}. `killed` counts the signals delivered so far.
 */
async function sweepRound(
  scan: SweepScan,
  round: number,
  killed: number,
): Promise<ReapResult & Pick<ProcessScan, "unread">> {
  const { found: survivors, unread } = await processesMatching(scan.match, scan.root, scan.self)
  if (survivors.length === 0 || round >= MAX_SWEEP_ROUNDS) {
    return { killed, survivors, unread }
  }
  let delivered = killed
  for (const pid of survivors) {
    const failure = killProcess(pid)
    if (failure === undefined) {
      delivered += 1
    } else {
      scan.log(`run process ${pid} could not be killed: ${failure}`)
    }
  }
  await pause(SWEEP_PAUSE_MS)
  return sweepRound(scan, round + 1, delivered)
}

/**
 * Kill every live process that `match` places in the unit, rescanning until a scan finds none or the round bound is
 * reached. Never throws: a failed scan or kill is reported through `log`, and the result names any pid still alive.
 * `label` names the unit in those reports.
 */
async function reapProcesses(
  label: string,
  match: ProcessMatch,
  log: (message: string) => void,
  self: number = process.pid,
): Promise<ReapResult> {
  try {
    const root = await matchRoot(match)
    const { killed, survivors, unread } = await sweepRound({ match, root, self, log }, 0, 0)
    if (survivors.length > 0) {
      log(
        `process sweep of ${label} left ${survivors.length} process(es) alive: ${survivors.join(", ")}`,
      )
    }
    const [first] = unread
    if (first !== undefined) {
      log(
        `process sweep of ${label} could not finish: ${countOf(unread.length, "process")} of this user could not be read, first ${first}`,
      )
    }
    return { killed, survivors }
  } catch (error) {
    log(`process sweep of ${label} could not finish: ${errorMessage(error)}`)
    return { killed: 0, survivors: [] }
  }
}

/** The canonical directory `match` names, which `/proc` reports working directories under. */
function matchRoot(match: ProcessMatch): Promise<string | undefined> {
  if (match.directory === undefined) {
    return Promise.resolve(undefined)
  }
  return canonicalPath(match.directory)
}

/** Live pids, other than `self`, that `match` places in the unit and that could be read, without signalling any. */
async function matchingProcesses(
  match: ProcessMatch,
  self: number = process.pid,
): Promise<number[]> {
  return [...(await processesMatching(match, await matchRoot(match), self)).found]
}

/** Kill every live process whose working directory is `directory` or lies beneath it. */
function reapRunProcesses(
  directory: string,
  log: (message: string) => void,
  self?: number,
): Promise<ReapResult> {
  return reapProcesses(directory, { directory }, log, self)
}

export type { ProcessMatch, ReapResult }
export { killProcess, matchingProcesses, reapProcesses, reapRunProcesses }

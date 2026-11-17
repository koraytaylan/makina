/**
 * The host's sweep of a run's leftover processes. A role's background shell, a gate's daemon or a `wrangler dev`
 * started inside a run's checkouts can outlive every process group and sandbox the host tracks: a role's shell is
 * a child of the main session, and a daemonized server escapes its gate's group. Once a run settles, nothing it
 * started may keep running, so the host kills every live process whose working directory lies inside the run's
 * own state directory, rescanning until none is left. Linux `/proc` is the only source of that view, so a platform
 * without it reports the sweep as not done rather than guessing.
 */

import { readdir, readlink } from "node:fs/promises"
import { join, sep } from "node:path"
import process from "node:process"
import { errorCode, errorMessage } from "./errorMessage.ts"
import { canonicalPath } from "./fsCanonicalPath.ts"

const PROC_ROOT = "/proc"
/** The suffix `/proc/<pid>/cwd` carries once the directory was removed. */
const DELETED_SUFFIX = " (deleted)"
const ALL_DIGITS = /^\d+$/u
/** Rescans after each kill: a killed process can leave children that the next scan finds. */
const MAX_SWEEP_ROUNDS = 5
const SWEEP_PAUSE_MS = 200
const PROCESS_GONE_CODE = "ESRCH"

/** What one sweep found and did. */
interface ReapResult {
  /** Processes the sweep signalled, summed over every round. */
  readonly killed: number
  /** Pids still alive under the run after the last round; empty when the sweep is complete. */
  readonly survivors: readonly number[]
}

/**
 * The directory a process runs in, as `/proc` reports it, without the removed-directory suffix. Any failure to read
 * it (the process exited mid-scan, has no directory such as a kernel thread, or belongs to another user) leaves it
 * unmatched: a process whose directory cannot be read is not shown to belong to the run, and one unreadable pid
 * must not stop the sweep of the others.
 */
async function workingDirectory(pid: number): Promise<string | undefined> {
  try {
    const cwd = await readlink(join(PROC_ROOT, String(pid), "cwd"))
    if (cwd.endsWith(DELETED_SUFFIX)) {
      return cwd.slice(0, -DELETED_SUFFIX.length)
    }
    return cwd
  } catch {
    return undefined
  }
}

/** Live pids, other than `self`, whose working directory is `root` or lies beneath it. */
async function processesUnder(root: string, self: number): Promise<number[]> {
  const pids = (await readdir(PROC_ROOT))
    .filter((entry) => ALL_DIGITS.test(entry))
    .map(Number)
    .filter((pid) => pid !== self)
  const directories = await Promise.all(pids.map((pid) => workingDirectory(pid)))
  return pids.filter((_, index) => {
    const directory = directories[index]
    return directory !== undefined && (directory === root || directory.startsWith(`${root}${sep}`))
  })
}

/** What one sweep scans for and reports to. */
interface SweepScan {
  readonly root: string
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
 * Kill every live process whose working directory is inside `directory`, rescanning until a scan finds none or
 * the round bound is reached. Never throws: a failed scan or kill is reported through `log`, and the result names
 * any pid still alive, so the caller can say what is left running.
 */
async function reapRunProcesses(
  directory: string,
  log: (message: string) => void,
  self: number = process.pid,
): Promise<ReapResult> {
  try {
    const root = await canonicalPath(directory)
    const result = await sweepRound({ root, self, log }, 0, 0)
    if (result.survivors.length > 0) {
      log(
        `run process sweep of ${directory} left ${result.survivors.length} process(es) alive: ${result.survivors.join(", ")}`,
      )
    }
    return result
  } catch (error) {
    log(`run process sweep of ${directory} could not finish: ${errorMessage(error)}`)
    return { killed: 0, survivors: [] }
  }
}

/**
 * One scan of the run's processes and the kill of each one found, then a rescan after a pause, up to
 * {@link MAX_SWEEP_ROUNDS}. `killed` counts the signals delivered so far.
 */
async function sweepRound(scan: SweepScan, round: number, killed: number): Promise<ReapResult> {
  const survivors = await processesUnder(scan.root, scan.self)
  if (survivors.length === 0 || round >= MAX_SWEEP_ROUNDS) {
    return { killed, survivors }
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

export type { ReapResult }
export { reapRunProcesses }

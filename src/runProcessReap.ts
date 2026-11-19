/**
 * The host's sweep of leftover processes. A role's background shell, a gate's daemon or a `wrangler dev` started by
 * a run can outlive every process group and sandbox the host tracks: a role's shell is a child of the main session,
 * and a daemonized server escapes its gate's group. The host therefore kills, by identity rather than by group, every
 * live process that belongs to a unit of work it is ending: either its working directory lies inside the unit's
 * directory, or its environment carries the unit's own variable (a role's private `TMPDIR`), which survives a `cd`,
 * `setsid` or daemonizing. The sweep rescans until none is left. Linux `/proc` is the only source of that view, so a
 * platform without it reports the sweep as not done rather than guessing.
 */

import { readdir, readFile, readlink } from "node:fs/promises"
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
  /** Pids still alive under the match after the last round; empty when the sweep is complete. */
  readonly survivors: readonly number[]
}

/** The directory a process runs in, as `/proc` reports it, without the removed-directory suffix. */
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

/**
 * The environment entries of a process. Any failure to read them (the process exited mid-scan, is a kernel thread,
 * or belongs to another user) yields none: a process that cannot be read is not shown to belong to the unit, and
 * one unreadable pid must not stop the sweep of the others.
 */
async function environmentEntries(pid: number): Promise<readonly string[]> {
  try {
    const text = await readFile(join(PROC_ROOT, String(pid), "environ"), "utf8")
    return text.split(ENVIRONMENT_SEPARATOR)
  } catch {
    return []
  }
}

/** Whether a process's directory or environment places it in `match`. */
async function matches(
  pid: number,
  match: ProcessMatch,
  root: string | undefined,
): Promise<boolean> {
  if (root !== undefined) {
    const directory = await workingDirectory(pid)
    if (directory !== undefined && (directory === root || directory.startsWith(`${root}${sep}`))) {
      return true
    }
  }
  if (match.variable !== undefined) {
    const entry = `${match.variable.name}=${match.variable.value}`
    return (await environmentEntries(pid)).includes(entry)
  }
  return false
}

/** Live pids, other than `self`, that `match` places in the unit. */
async function processesMatching(
  match: ProcessMatch,
  root: string | undefined,
  self: number,
): Promise<number[]> {
  const pids = (await readdir(PROC_ROOT))
    .filter((entry) => ALL_DIGITS.test(entry))
    .map(Number)
    .filter((pid) => pid !== self)
  const hits = await Promise.all(pids.map((pid) => matches(pid, match, root)))
  return pids.filter((_, index) => hits[index])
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
async function sweepRound(scan: SweepScan, round: number, killed: number): Promise<ReapResult> {
  const survivors = await processesMatching(scan.match, scan.root, scan.self)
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
    const result = await sweepRound({ match, root, self, log }, 0, 0)
    if (result.survivors.length > 0) {
      log(
        `process sweep of ${label} left ${result.survivors.length} process(es) alive: ${result.survivors.join(", ")}`,
      )
    }
    return result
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

/** Live pids, other than `self`, that `match` places in the unit, without signalling any of them. */
async function matchingProcesses(
  match: ProcessMatch,
  self: number = process.pid,
): Promise<number[]> {
  return processesMatching(match, await matchRoot(match), self)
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

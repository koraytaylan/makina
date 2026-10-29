/**
 * Orphan reaping of role processes: an earlier engine that died can leave role process groups
 * running. A role's process driver writes a pid record into its state directory, and a later engine
 * proves the record's process identity from its /proc start time before it signals the group.
 */

import { readdir, readFile, rm } from "node:fs/promises"
import { join } from "node:path"
import process from "node:process"
import { asRefusal, errorCode } from "../errorMessage.ts"
import { pathPresent, unlessAbsent, unlessMissing } from "../fsPath.ts"
import { isPlainRecord, isPositiveSafeInteger } from "../record.ts"
import { forEachSequentially } from "../sequential.ts"

/** Name of the pid record a role process driver writes inside its role state directory. */
const ROLE_PID_FILE = "pid.json"

/** Default /proc mount a reaper reads process identity from. */
const PROC_ROOT = "/proc"

/** Index of the starttime field in /proc/<pid>/stat, counted after the parenthesised command name. */
const PROC_START_TIME_INDEX = 19

/** Offset past the closing parenthesis of the command name in /proc/<pid>/stat. */
const PROC_COMMAND_END_OFFSET = 2

/** Interval between checks while a reaped role group winds down. */
const ROLE_STOP_POLL_MS = 100

/** Checks a reaped role group gets after SIGTERM, and again after SIGKILL, before the reap fails. */
const ROLE_STOP_POLLS = 50

/** A /proc start time: decimal clock ticks. */
const START_TICKS_PATTERN = /^[0-9]+$/u

/** Identity of one role process group: its pid, its group id and its /proc start time, so a reused pid is never signalled. */
interface RolePidRecord {
  readonly pid: number
  readonly pgid: number
  readonly startTicks: string
}

/** Seams of the orphan reaper; production uses the defaults, tests replace the process-facing ones. */
interface RoleReapOptions {
  readonly procRoot?: string
  readonly signalGroup?: (pgid: number, signal: NodeJS.Signals) => void
  readonly groupAlive?: (pgid: number) => boolean
  /** Checks a stopping group gets, and the wait between them; tests shorten both. */
  readonly stopPolls?: number
  readonly pollMs?: number
}

/** Reap seams after their defaults are applied. */
interface ResolvedReapOptions {
  readonly procRoot: string
  readonly groupAlive: (pgid: number) => boolean
  readonly signalGroup: (pgid: number, signal: NodeJS.Signals) => void
  readonly stopPolls: number
  readonly pollMs: number
}

/** Whether a pid record holds exactly the shape the reaper reads. */
function isPidRecord(value: unknown): value is RolePidRecord {
  return (
    isPlainRecord(value) &&
    isPositiveSafeInteger(value.pid) &&
    isPositiveSafeInteger(value.pgid) &&
    typeof value.startTicks === "string" &&
    START_TICKS_PATTERN.test(value.startTicks)
  )
}

/** Parses one pid record, refusing any text or shape the reaper does not hold. */
function parsePidRecord(path: string, text: string): RolePidRecord {
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    value = undefined
  }
  if (isPidRecord(value)) {
    return { pid: value.pid, pgid: value.pgid, startTicks: value.startTicks }
  }
  throw new Error(
    asRefusal(`role pid record ${path} is malformed; check its process and remove the record`),
  )
}

/** Whether a pid still names a live process group: a group with no member left answers ESRCH. */
function groupIsAlive(pgid: number): boolean {
  try {
    process.kill(-pgid, 0)
    return true
  } catch (error) {
    return errorCode(error) !== "ESRCH"
  }
}

/** Signals a process group; a group already gone is not an error. */
function signalGroup(pgid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pgid, signal)
  } catch (error) {
    if (errorCode(error) !== "ESRCH") {
      throw error
    }
  }
}

/**
 * The start time of a process from its /proc stat record, or undefined when the process is gone.
 * The command name is parenthesised and may contain spaces, so fields are read after its last `)`.
 */
async function procStartTicks(pid: number, procRoot = PROC_ROOT): Promise<string | undefined> {
  let stat: string
  try {
    stat = await readFile(join(procRoot, String(pid), "stat"), "utf8")
  } catch (error) {
    if (errorCode(error) === "ENOENT") {
      return undefined
    }
    throw error
  }
  const fields = stat.slice(stat.lastIndexOf(")") + PROC_COMMAND_END_OFFSET).split(" ")
  return fields[PROC_START_TIME_INDEX]
}

/** Resolves once `ms` has elapsed. */
function delay(ms: number): Promise<void> {
  return new Promise<void>((resolve) => {
    setTimeout(resolve, ms)
  })
}

/** Whether the process group is gone, polled for at most `polls` checks. */
async function groupSettles(
  options: ResolvedReapOptions,
  pgid: number,
  polls = options.stopPolls,
): Promise<boolean> {
  if (!options.groupAlive(pgid)) {
    return true
  }
  if (polls === 0) {
    return false
  }
  await delay(options.pollMs)
  return groupSettles(options, pgid, polls - 1)
}

/**
 * Stops one recorded role group and removes its record. A pid whose start time no longer matches
 * was reused by another process, so only the stale record goes. A group that survives SIGKILL keeps
 * its record and fails the reap, so startup never adopts a run over a live role.
 */
async function reapRole(
  path: string,
  record: RolePidRecord,
  options: ResolvedReapOptions,
): Promise<void> {
  const startTicks = await procStartTicks(record.pid, options.procRoot)
  if (startTicks === record.startTicks) {
    options.signalGroup(record.pgid, "SIGTERM")
    if (!(await groupSettles(options, record.pgid))) {
      options.signalGroup(record.pgid, "SIGKILL")
      if (!(await groupSettles(options, record.pgid))) {
        throw new Error(
          asRefusal(`role process ${record.pid} survived SIGKILL; its record ${path} is kept`),
        )
      }
    }
  }
  await rm(path, { force: true })
}

/**
 * Reaps the role processes a previous engine left running, before this engine adopts any saved run.
 * Each role state directory under `stateRoot` may hold one pid record. A malformed record, or a /proc
 * that cannot prove a process's identity, refuses startup, and nothing is signalled before every
 * record has been read and checked.
 */
async function reapOrphanRoles(stateRoot: string, options: RoleReapOptions = {}): Promise<void> {
  const resolved: ResolvedReapOptions = {
    procRoot: options.procRoot ?? PROC_ROOT,
    groupAlive: options.groupAlive ?? groupIsAlive,
    signalGroup: options.signalGroup ?? signalGroup,
    stopPolls: options.stopPolls ?? ROLE_STOP_POLLS,
    pollMs: options.pollMs ?? ROLE_STOP_POLL_MS,
  }
  const names = await unlessMissing(readdir(stateRoot), [] as string[])
  const records: { path: string; record: RolePidRecord }[] = []
  await forEachSequentially(names, async (name) => {
    const path = join(stateRoot, name, ROLE_PID_FILE)
    const text = await unlessAbsent(readFile(path, "utf8"))
    if (text !== undefined) {
      records.push({ path, record: parsePidRecord(path, text) })
    }
  })
  if (records.length === 0) {
    return
  }
  if (!(await pathPresent(join(resolved.procRoot, "self", "stat")))) {
    throw new Error(
      asRefusal(
        `cannot verify role processes without ${resolved.procRoot}; their records are kept`,
      ),
    )
  }
  await forEachSequentially(records, ({ path, record }) => reapRole(path, record, resolved))
}

export { procStartTicks, ROLE_PID_FILE, reapOrphanRoles }

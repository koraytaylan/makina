/**
 * Process-wide record of live role processes and their on-disk pid records. A pid record names the
 * process group a role was started in; before a role starts again, a record left by an engine that
 * died is reaped only when the recorded process still matches its start time and session id, so a
 * recycled pid is never signalled. Identity is read from Linux `/proc`, so a leftover record on
 * another platform fails closed.
 */

import { readdir, rm } from "node:fs/promises"
import { join } from "node:path"
import process from "node:process"
import { settleAll } from "../dispose.ts"
import { asRefusal, errorCode } from "../errorMessage.ts"
import {
  PRIVATE_FILE_MODE,
  readBoundedStateFile,
  unlessMissing,
  writeFileAtomic,
} from "../fsPath.ts"
import { reloadSafeRegistry } from "../hostRegistry.ts"
import { parseJsonText } from "../jsonSpans.ts"
import { isPlainRecord, isPositiveSafeInteger } from "../record.ts"
import { signalProcessGroup } from "../runShell.ts"
import { REPEAT, repeatSequentially } from "../sequential.ts"
import type { RoleProcess } from "./roleContract.ts"

const REGISTRY_NAME = "claudeRoleProcesses"
/** The pid record of a role's current process, inside its private state directory. */
const PID_RECORD_FILE = "pid.json"
const PROC_ROOT = "/proc"
/** Byte bounds for the pid record and the `/proc` files read for identity; a larger file fails the read closed. */
const MAX_PID_RECORD_BYTES = 4096
const MAX_PROC_STAT_BYTES = 4096
const MAX_PROC_CMDLINE_BYTES = 1_048_576
/** Field 22 of `/proc/<pid>/stat` (start time in clock ticks), counted from field 3 after the command name. */
const STAT_START_TIME_INDEX = 19
const DIGITS = /^\d+$/

/** Identity of a process as Linux reports it: its start time and its full command line. */
interface ProcessIdentity {
  readonly startTime: string
  readonly commandLine: string
}

/** The engine process that started a role: its identity decides whether the role is still supervised. */
interface OwnerRecord {
  readonly pid: number
  readonly startTime: string
}

/** A role's pid record: the process it started, the session it serves and the engine that owns it. */
interface PidRecord {
  readonly pid: number
  readonly startTime: string
  readonly sessionId: string
  readonly owner: OwnerRecord
}

/** Outcome of reaping a state directory's pid record. */
type ReapOutcome = "none" | "gone" | "stale" | "owned" | "reaped"

/** Polls, and the wait between them, for a process group to vanish after SIGKILL (about 5 s). */
const GROUP_SETTLE_POLLS = 50
const GROUP_SETTLE_MS = 100

const liveRegistry = (): Map<string, RoleProcess> =>
  reloadSafeRegistry(REGISTRY_NAME, () => new Map<string, RoleProcess>())

function pidRecordPath(stateDir: string): string {
  return join(stateDir, PID_RECORD_FILE)
}

/** Refuses a session that already has a live role process; the one refusal text for both the start check and the record step. */
function assertRoleNotLive(sessionId: string): void {
  if (liveRegistry().has(sessionId)) {
    throw new Error(asRefusal(`a role process is already live for session ${sessionId}`))
  }
}

/** Records a started role; a second live process for the same session is refused, changing nothing. */
function trackRoleProcess(role: RoleProcess): void {
  assertRoleNotLive(role.sessionId)
  liveRegistry().set(role.sessionId, role)
}

function untrackRoleProcess(role: RoleProcess): void {
  const live = liveRegistry()
  if (live.get(role.sessionId) === role) {
    live.delete(role.sessionId)
  }
}

/**
 * Records a role's process under its state directory, naming this engine process as its owner. The
 * owner identity is read from /proc at write time, so a later engine can tell a live owner from a dead one.
 */
async function writePidRecord(stateDir: string, record: Omit<PidRecord, "owner">): Promise<void> {
  const self = await processIdentity(process.pid)
  if (self === undefined) {
    throw new Error(asRefusal("engine process has no identity to record its roles under"))
  }
  const owner: OwnerRecord = { pid: process.pid, startTime: self.startTime }
  await writeFileAtomic(pidRecordPath(stateDir), JSON.stringify({ ...record, owner }), {
    mode: PRIVATE_FILE_MODE,
  })
}

/** Removes the pid record; a failed removal is refused naming the record and its errno, with the record kept. */
async function removePidRecord(stateDir: string): Promise<void> {
  const path = pidRecordPath(stateDir)
  try {
    await rm(path, { force: true })
  } catch (error) {
    throw new Error(
      asRefusal(`pid record ${path} could not be removed, so it is kept: ${errorCode(error)}`),
      {
        cause: error,
      },
    )
  }
}

/** The record, or undefined when none exists; an unreadable or malformed record throws and is kept. */
async function readPidRecord(stateDir: string): Promise<PidRecord | undefined> {
  const text = await readBoundedStateFile(pidRecordPath(stateDir), MAX_PID_RECORD_BYTES)
  if (text === undefined) {
    return undefined
  }
  const parsed = parseJsonText(text)
  if (parsed === undefined) {
    throw new Error(asRefusal(`pid record ${pidRecordPath(stateDir)} is not JSON`))
  }
  if (
    !(isPlainRecord(parsed) && isPositiveSafeInteger(parsed.pid)) ||
    typeof parsed.startTime !== "string" ||
    typeof parsed.sessionId !== "string" ||
    !isOwnerRecord(parsed.owner)
  ) {
    throw new Error(asRefusal(`pid record ${pidRecordPath(stateDir)} is malformed`))
  }
  return {
    pid: parsed.pid,
    startTime: parsed.startTime,
    sessionId: parsed.sessionId,
    owner: { pid: parsed.owner.pid, startTime: parsed.owner.startTime },
  }
}

/** Whether a value is an owner identity: a positive pid and a start-time string. */
function isOwnerRecord(value: unknown): value is OwnerRecord {
  return (
    isPlainRecord(value) && isPositiveSafeInteger(value.pid) && typeof value.startTime === "string"
  )
}

/** Whether the engine that owns a record is still the live process it was when it started the role. */
async function ownerIsLive(owner: OwnerRecord): Promise<boolean> {
  const identity = await processIdentity(owner.pid)
  return identity !== undefined && identity.startTime === owner.startTime
}

/** The identity of a live process, or undefined when no process has this pid. */
async function processIdentity(pid: number): Promise<ProcessIdentity | undefined> {
  if (process.platform !== "linux") {
    throw new Error(asRefusal("role process identity needs Linux /proc to verify a recorded pid"))
  }
  const stat = await readBoundedStateFile(join(PROC_ROOT, String(pid), "stat"), MAX_PROC_STAT_BYTES)
  if (stat === undefined) {
    return undefined
  }
  const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ")
  const startTime = fields[STAT_START_TIME_INDEX]
  if (startTime === undefined || !DIGITS.test(startTime)) {
    throw new Error(asRefusal(`process ${pid} has an unreadable stat record`))
  }
  const command = await readBoundedStateFile(
    join(PROC_ROOT, String(pid), "cmdline"),
    MAX_PROC_CMDLINE_BYTES,
  )
  if (command === undefined) {
    return undefined
  }
  return { startTime, commandLine: command }
}

/** Whether a live process is the one a pid record describes: its start time and a command line naming the session. */
function isRecordedProcess(record: PidRecord, identity: ProcessIdentity): boolean {
  return identity.startTime === record.startTime && identity.commandLine.includes(record.sessionId)
}

/** `gone`: no process at the pid, or the recorded leader as a zombie (same start time, empty command line). */
type LeaderState = "gone" | "recorded" | "other"

function leaderState(record: PidRecord, identity: ProcessIdentity | undefined): LeaderState {
  if (
    identity === undefined ||
    (identity.commandLine === "" && identity.startTime === record.startTime)
  ) {
    return "gone"
  }
  if (isRecordedProcess(record, identity)) {
    return "recorded"
  }
  return "other"
}

/**
 * Reaps the process group a state directory's pid record names, when that group is still the one the
 * record describes. A record whose leader and group are both gone is removed without any signal; a
 * record whose leader is gone or a zombie but whose group has a surviving child is reaped like a live
 * one. A record whose pid now belongs to another process is removed without any signal.
 */
async function reapRecordedRoleProcess(stateDir: string): Promise<ReapOutcome> {
  const record = await readPidRecord(stateDir)
  if (record === undefined) {
    return "none"
  }
  // A role another live engine supervises is never signalled: only a record whose engine died is an orphan.
  if (record.owner.pid !== process.pid && (await ownerIsLive(record.owner))) {
    return "owned"
  }
  const state = leaderState(record, await processIdentity(record.pid))
  if (state === "other") {
    await removePidRecord(stateDir)
    return "stale"
  }
  // The leader exited, but its group may still hold a child the role started: a pid is not reused
  // while it names a live group, so a live group with no process at that pid is the recorded group.
  if (state === "gone" && !groupAlive(record.pid)) {
    await removePidRecord(stateDir)
    return "gone"
  }
  const failure = signalProcessGroup(record.pid, "SIGKILL")
  if (failure !== undefined) {
    throw new Error(
      asRefusal(`orphan role process ${record.pid} could not be terminated: ${failure}`),
    )
  }
  if (!(await groupSettles(record.pid))) {
    throw new Error(
      asRefusal(
        `role process ${record.pid} survived SIGKILL; its record ${pidRecordPath(stateDir)} is kept`,
      ),
    )
  }
  await removePidRecord(stateDir)
  return "reaped"
}

/**
 * Kills the process group of every role this engine started and still records, for a forced exit that
 * would otherwise leave them running until a later engine reaps them. Other engines' records are left alone.
 */
async function killOwnedRoleGroups(stateRoot: string): Promise<void> {
  const entries = (await unlessMissing(readdir(stateRoot, { withFileTypes: true }))) ?? []
  await settleAll(
    entries
      .filter((entry) => entry.isDirectory())
      .map((entry) => killOwnedRole(join(stateRoot, entry.name))),
    (failed) => `${failed} role process group(s) could not be killed`,
  )
}

/** Kills one state directory's role group when its record is this engine's and still names the live process. */
async function killOwnedRole(stateDir: string): Promise<void> {
  const record = await readPidRecord(stateDir)
  if (record === undefined || record.owner.pid !== process.pid) {
    return
  }
  const state = leaderState(record, await processIdentity(record.pid))
  if (state === "other") {
    return
  }
  // With the leader gone or a zombie, a live group is still the recorded one (see reapRecordedRoleProcess).
  if (state === "gone" && !groupAlive(record.pid)) {
    return
  }
  const failure = signalProcessGroup(record.pid, "SIGKILL")
  if (failure !== undefined) {
    throw new Error(asRefusal(`role process ${record.pid} could not be killed: ${failure}`))
  }
}

/** Whether any process still belongs to process group `pgid`; a permission failure counts as alive. */
function groupAlive(pgid: number): boolean {
  try {
    process.kill(-pgid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH"
  }
}

/** Polls until the group is gone; false when it survives every poll. */
function groupSettles(pgid: number): Promise<boolean> {
  return repeatSequentially(async (attempt) => {
    if (!groupAlive(pgid)) {
      return true
    }
    if (attempt + 1 >= GROUP_SETTLE_POLLS) {
      return false
    }
    await Bun.sleep(GROUP_SETTLE_MS)
    return REPEAT
  })
}

export type { ProcessIdentity }
export {
  assertRoleNotLive,
  killOwnedRoleGroups,
  MAX_PID_RECORD_BYTES,
  PID_RECORD_FILE,
  PROC_ROOT,
  processIdentity,
  readPidRecord,
  reapRecordedRoleProcess,
  removePidRecord,
  trackRoleProcess,
  untrackRoleProcess,
  writePidRecord,
}

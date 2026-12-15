/**
 * One process as macOS `ps` reports it: its process group, whether it is a zombie, its start time and its full
 * command line, as macOS has no `/proc` to read them from. A pid `ps` does not know is gone; any other answer
 * it cannot read (a failure, a deadline, output that does not parse or names another pid) is a refusal, never
 * "gone" and never a guess.
 *
 * `ps` prints the start time (`lstart`) to the second, read here in UTC so every engine reads the same value
 * whatever its time zone, and recorded as seconds since the epoch: digits, as the Linux clock-tick count is. The
 * command line is the arguments joined by spaces, where Linux separates them with NUL; a zombie's is `<defunct>`,
 * and arguments `ps` could not read are no command line.
 */

import { dlopen, FFIType, ptr } from "bun:ffi"
import process from "node:process"
import { asRefusal } from "@makina/core/errorMessage.ts"
import { excerpt } from "@makina/core/excerpt.ts"
import { LC_ALL_KEY, TZ_KEY } from "@makina/core/externalKeys.ts"
import { hostPlatform } from "@makina/core/hostPlatform.ts"
import { type ProgramRun, runProgram } from "@makina/core/runProgram.ts"

const PS_PROGRAM = "/bin/ps"
/** The columns, the command line last so its spaces stay whole; `-ww` never cuts it. */
const PS_COLUMNS = "pid=,pgid=,stat=,lstart=,command="
/** Lightweight start-time columns only; avoids scanning large process argument blocks. */
const PS_START_COLUMNS = "pid=,lstart="
/** Small byte bound for `pid=,lstart=` replies. */
const MAX_PS_START_BYTES = 256
const PS_START_ROW =
  /^\s*(?<pid>\d+)\s+[A-Z][a-z]{2} (?<month>[A-Z][a-z]{2}) +(?<day>\d{1,2}) (?<hour>\d{2}):(?<minute>\d{2}):(?<second>\d{2}) (?<year>\d{4}) *\n?$/u
/** English month names for `lstart`, and a start time in UTC whatever the engine's zone. */
const PS_ENVIRONMENT: Readonly<Record<string, string>> = { [LC_ALL_KEY]: "C", [TZ_KEY]: "UTC" }
const PS_TIMEOUT_MS = 10_000
/** A command line is bounded by the kernel's argument space (1 MiB on macOS); twice that bounds the reply. */
const MAX_PS_BYTES = 2_097_152
/** Bound on the `ps` diagnostics a refusal quotes. */
const MAX_PS_DIAGNOSTIC_CHARACTERS = 300
/** The exit status `ps` gives when no process has the pid, with no output at all. */
const PS_NO_MATCH_CODE = 1
const MILLISECONDS_PER_SECOND = 1000
/** The largest pid macOS gives a process (`PID_MAX`); `ps` refuses a larger one rather than finding none. */
const MACOS_PID_MAX = 99_999
/** macOS `sys/proc_info.h`: `PROC_PIDTBSDINFO` flavor, `struct proc_bsdinfo` size, and `pbi_start_tvsec` byte offset. */
const PROC_PIDTBSDINFO = 3
const PROC_BSDINFO_SIZE = 136
const PBI_START_TVSEC_OFFSET = 120
const SYSTEM_LIBRARY = "libSystem.B.dylib"
const PROC_PIDINFO_SYMBOL = "proc_pidinfo"
const ZERO_U64 = 0n

function openProcPidInfo() {
  const library = dlopen(SYSTEM_LIBRARY, {
    [PROC_PIDINFO_SYMBOL]: {
      args: [FFIType.i32, FFIType.i32, FFIType.u64, FFIType.ptr, FFIType.i32],
      returns: FFIType.i32,
    },
  })
  return library.symbols[PROC_PIDINFO_SYMBOL]
}

type ProcPidInfoFn = ReturnType<typeof openProcPidInfo>

let loadedProcPidInfo: ProcPidInfoFn | undefined | null = null

function loadProcPidInfo(): ProcPidInfoFn | undefined {
  if (loadedProcPidInfo !== null) {
    return loadedProcPidInfo
  }
  try {
    loadedProcPidInfo = openProcPidInfo()
  } catch {
    loadedProcPidInfo = undefined
  }
  return loadedProcPidInfo
}

function isProcessMissing(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return false
  } catch (error) {
    return error instanceof Error && "code" in error && error.code === "ESRCH"
  }
}

/**
 * Reads a macOS process's start time (UTC epoch seconds) directly via `proc_pidinfo(PROC_PIDTBSDINFO)`
 * without spawning `/bin/ps`. Returns `"missing"` when the process does not exist (`ESRCH`), or
 * `"fallback"` when `/bin/ps` is needed (for example `EPERM` or non-macOS).
 */
function procPidInfoStartTime(
  pid: number,
):
  | { readonly status: "ok"; readonly startTime: string }
  | { readonly status: "missing" | "fallback" } {
  const procPidInfo = loadProcPidInfo()
  if (procPidInfo === undefined) {
    return { status: "fallback" }
  }
  const buffer = new Uint8Array(PROC_BSDINFO_SIZE)
  const written = procPidInfo(pid, PROC_PIDTBSDINFO, ZERO_U64, ptr(buffer), PROC_BSDINFO_SIZE)
  if (written === PROC_BSDINFO_SIZE) {
    const seconds = new DataView(buffer.buffer).getBigUint64(PBI_START_TVSEC_OFFSET, true)
    return { status: "ok", startTime: String(seconds) }
  }
  if (isProcessMissing(pid)) {
    return { status: "missing" }
  }
  return { status: "fallback" }
}
/**
 * One `ps` row: pid, group, state, the `lstart` time (`Wed Dec  2 21:21:48 2026`) and the command line, which
 * may hold any character, newlines included.
 */
const PS_ROW =
  /^\s*(?<pid>\d+)\s+(?<group>\d+)\s+(?<state>\S+)\s+[A-Z][a-z]{2} (?<month>[A-Z][a-z]{2}) +(?<day>\d{1,2}) (?<hour>\d{2}):(?<minute>\d{2}):(?<second>\d{2}) (?<year>\d{4})(?: +(?<command>.*?))?\n?$/su
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]
/** The state letter `ps` gives a zombie, first in its `stat` column. */
const ZOMBIE_STATE = "Z"
/**
 * What `ps` prints in place of arguments it could not read, as while a process replaces its program or
 * exits: the process's name in parentheses.
 */
const UNREAD_ARGUMENTS = /^\(.+\)$/u

/** One process as `ps` reports it. */
interface PsRecord {
  readonly processGroup: number
  readonly zombie: boolean
  /** Seconds since the epoch, in digits. */
  readonly startTime: string
  readonly commandLine: string
}

/** The epoch seconds of an `lstart` time read in UTC, or undefined when it names no real time. */
function lstartSeconds(fields: Record<string, string | undefined>): string | undefined {
  const month = MONTHS.indexOf(fields.month ?? "")
  const [year, day, hour, minute, second] = [
    fields.year,
    fields.day,
    fields.hour,
    fields.minute,
    fields.second,
  ].map((field) => Number(field ?? Number.NaN))
  const date = new Date(Date.UTC(Number(year), month, day, hour, minute, second))
  const read = [
    date.getUTCFullYear(),
    date.getUTCMonth(),
    date.getUTCDate(),
    date.getUTCHours(),
    date.getUTCMinutes(),
    date.getUTCSeconds(),
  ]
  const written = [year, month, day, hour, minute, second]
  if (month < 0 || read.some((value, index) => value !== written[index])) {
    return undefined
  }
  return String(date.getTime() / MILLISECONDS_PER_SECOND)
}

/**
 * The command line a `ps` command column gives: none for arguments `ps` could not read, so the process is
 * told from another by its start time, as a zombie is, and never taken for another for want of its arguments.
 */
function commandLineOf(command: string): string {
  if (UNREAD_ARGUMENTS.test(command)) {
    return ""
  }
  return command
}

/** The record a `ps` reply of {@link PS_COLUMNS} gives for `pid`, or undefined when it does not parse as one. */
function parsePsRecord(text: string, pid: number): PsRecord | undefined {
  const fields = PS_ROW.exec(text)?.groups
  if (fields === undefined || Number(fields.pid) !== pid) {
    return undefined
  }
  const startTime = lstartSeconds(fields)
  if (startTime === undefined) {
    return undefined
  }
  return {
    processGroup: Number(fields.group),
    zombie: (fields.state ?? "").startsWith(ZOMBIE_STATE),
    startTime,
    commandLine: commandLineOf(fields.command ?? ""),
  }
}

/** Runs `/bin/ps` for `pid` with `columns` and validates common failure / absent-pid outcomes. */
async function queryPs(
  pid: number,
  columns: string,
  maxBytes: number,
  flags: readonly string[] = [],
): Promise<string | undefined> {
  if (pid > MACOS_PID_MAX) {
    return undefined
  }
  const run = await runProgram(PS_PROGRAM, [...flags, "-o", columns, "-p", String(pid)], {
    variables: PS_ENVIRONMENT,
    timeoutMs: PS_TIMEOUT_MS,
    maxBytes,
  })
  return unwrapPsOutput(run, pid)
}

/** Validates a completed `/bin/ps` run, returning stdout or undefined when no process holds `pid`. */
function unwrapPsOutput(run: ProgramRun, pid: number): string | undefined {
  if (run.ended === "failed") {
    throw new Error(asRefusal(`process ${pid} could not be read with ps: ${run.reason}`))
  }
  if (run.code === PS_NO_MATCH_CODE && run.stdout === "" && run.stderr === "") {
    return undefined
  }
  if (run.code !== 0) {
    const diagnostic = excerpt(run.stderr.trim(), MAX_PS_DIAGNOSTIC_CHARACTERS)
    throw new Error(
      asRefusal(`process ${pid} could not be read with ps: exit ${run.code}: ${diagnostic}`),
    )
  }
  return run.stdout
}

/** The record of `pid` from a `ps` run, undefined when `ps` knows no such process. */
function psRunRecord(run: ProgramRun, pid: number): PsRecord | undefined {
  const stdout = unwrapPsOutput(run, pid)
  if (stdout === undefined) {
    return undefined
  }
  const record = parsePsRecord(stdout, pid)
  if (record === undefined) {
    throw new Error(asRefusal(`process ${pid} has a ps record that cannot be read`))
  }
  return record
}

/** `pid` as `ps` reports it, or undefined when no process has this pid. */
async function readPsRecord(pid: number): Promise<PsRecord | undefined> {
  const stdout = await queryPs(pid, PS_COLUMNS, MAX_PS_BYTES, ["-ww"])
  if (stdout === undefined) {
    return undefined
  }
  const record = parsePsRecord(stdout, pid)
  if (record === undefined) {
    throw new Error(asRefusal(`process ${pid} has a ps record that cannot be read`))
  }
  return record
}

/** Only the start time of `pid`, preferring `proc_pidinfo` on macOS with `/bin/ps` fallback. */
async function readPsStartTime(pid: number): Promise<string | undefined> {
  if (pid <= 0 || !Number.isSafeInteger(pid) || pid > MACOS_PID_MAX) {
    return undefined
  }
  if (hostPlatform() === "macos") {
    const fast = procPidInfoStartTime(pid)
    if (fast.status === "ok") {
      return fast.startTime
    }
    if (fast.status === "missing") {
      return undefined
    }
  }
  const stdout = await queryPs(pid, PS_START_COLUMNS, MAX_PS_START_BYTES)
  if (stdout === undefined) {
    return undefined
  }
  const fields = PS_START_ROW.exec(stdout)?.groups
  let startTime: string | undefined
  if (fields !== undefined && Number(fields.pid) === pid) {
    startTime = lstartSeconds(fields)
  }
  if (startTime === undefined) {
    throw new Error(asRefusal(`process ${pid} has a ps record that cannot be read`))
  }
  return startTime
}

export { parsePsRecord, procPidInfoStartTime, psRunRecord, readPsRecord, readPsStartTime }

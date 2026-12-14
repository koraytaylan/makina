/**
 * Identity of a live process: the start time and command line that tell a role's recorded process from a
 * recycled pid. Linux reports it through `/proc`, macOS through `ps` (roleProcessPs.ts); any other platform fails
 * closed rather than guessing. An identity is only ever compared with one read on the same system.
 */

import { join } from "node:path"
import { asRefusal, errorCode } from "@makina/core/errorMessage.ts"
import { readBoundedStateFile } from "@makina/core/fsBoundedRead.ts"
import { hasLinuxKernel, hostPlatform } from "@makina/core/hostPlatform.ts"
import { readPsRecord, readPsStartTime } from "./roleProcessPs.ts"

const PROC_ROOT = "/proc"
/** Byte bounds for the `/proc` files read for identity; a larger file fails the read closed. */
const MAX_PROC_STAT_BYTES = 4096
const MAX_PROC_CMDLINE_BYTES = 1_048_576
/** Field 22 of `/proc/<pid>/stat` (start time in clock ticks), counted from field 3 after the command name. */
const STAT_START_TIME_INDEX = 19
/** Field 5 of `/proc/<pid>/stat` (process group), counted from field 3 after the command name. */
const STAT_PROCESS_GROUP_INDEX = 2
const DIGITS = /^\d+$/u
/** The error code Linux reports for a read of a `/proc` file whose process was reaped mid-read. */
const PROC_GONE_CODE = "ESRCH"

/**
 * Identity of a process: its start time and its full command line, which is empty for a zombie and, on macOS,
 * for a process whose arguments `ps` could not read. Linux separates the command line's arguments with NUL,
 * macOS with spaces, so a reader only ever looks for a word inside it.
 */
interface ProcessIdentity {
  readonly startTime: string
  readonly commandLine: string
}

/**
 * One `/proc/<pid>` file, or undefined when the process is gone: Linux fails a read of a reaped pid's file
 * with ESRCH, which proves the process absent just as a missing file does.
 */
async function readProcFile(
  pid: number,
  name: string,
  maxBytes: number,
): Promise<string | undefined> {
  try {
    return await readBoundedStateFile(join(PROC_ROOT, String(pid), name), maxBytes)
  } catch (error) {
    if (errorCode(error) === PROC_GONE_CODE) {
      return undefined
    }
    throw error
  }
}

/**
 * The fields of a `/proc/<pid>/stat` text after its command name, which is parenthesized and may contain
 * spaces: field 3 (state) is index 0. Index the fields with the `STAT_*_INDEX` constants.
 */
function statFields(stat: string): readonly string[] {
  return stat.slice(stat.lastIndexOf(")") + 2).split(" ")
}

/** The process group a `/proc/<pid>/stat` text records; undefined when the field is absent. */
function statProcessGroup(stat: string): string | undefined {
  return statFields(stat)[STAT_PROCESS_GROUP_INDEX]
}

/** The start time (clock ticks since boot) a `/proc/<pid>/stat` text records; undefined when absent or not digits. */
function statStartTime(stat: string): string | undefined {
  const startTime = statFields(stat)[STAT_START_TIME_INDEX]
  if (startTime === undefined || !DIGITS.test(startTime)) {
    return undefined
  }
  return startTime
}

/** The start time `/proc` gives a live process, or undefined when no process has this pid. */
async function procStartTime(pid: number): Promise<string | undefined> {
  const stat = await readProcFile(pid, "stat", MAX_PROC_STAT_BYTES)
  if (stat === undefined) {
    return undefined
  }
  const startTime = statStartTime(stat)
  if (startTime === undefined) {
    throw new Error(asRefusal(`process ${pid} has an unreadable stat record`))
  }
  return startTime
}

/** The start time of a live process without reading its command line, or undefined when gone. */
function processStartTime(pid: number): Promise<string | undefined> {
  const platform = hostPlatform()
  if (hasLinuxKernel(platform)) {
    return procStartTime(pid)
  }
  if (platform === "macos") {
    return readPsStartTime(pid)
  }
  return Promise.reject(
    new Error(
      asRefusal("role process identity needs Linux /proc or macOS ps to verify a recorded pid"),
    ),
  )
}

/** The identity `/proc` gives a live process, or undefined when no process has this pid. */
async function procIdentity(pid: number): Promise<ProcessIdentity | undefined> {
  const startTime = await procStartTime(pid)
  if (startTime === undefined) {
    return undefined
  }
  const command = await readProcFile(pid, "cmdline", MAX_PROC_CMDLINE_BYTES)
  if (command === undefined) {
    return undefined
  }
  return { startTime, commandLine: command }
}

/** The identity `ps` gives a live process, or undefined when no process has this pid. */
async function psIdentity(pid: number): Promise<ProcessIdentity | undefined> {
  const record = await readPsRecord(pid)
  if (record === undefined) {
    return undefined
  }
  if (record.zombie) {
    return { startTime: record.startTime, commandLine: "" }
  }
  return { startTime: record.startTime, commandLine: record.commandLine }
}

/** The identity of a live process, or undefined when no process has this pid. */
function processIdentity(pid: number): Promise<ProcessIdentity | undefined> {
  const platform = hostPlatform()
  if (hasLinuxKernel(platform)) {
    return procIdentity(pid)
  }
  if (platform === "macos") {
    return psIdentity(pid)
  }
  return Promise.reject(
    new Error(
      asRefusal("role process identity needs Linux /proc or macOS ps to verify a recorded pid"),
    ),
  )
}

export type { ProcessIdentity }
export { PROC_ROOT, processIdentity, processStartTime, statProcessGroup, statStartTime }

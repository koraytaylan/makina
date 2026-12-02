/**
 * Identity of a live process as Linux `/proc` reports it: the start time and command line that tell a role's
 * recorded process from a recycled pid. A platform without `/proc` fails closed rather than guessing.
 */

import { join } from "node:path"
import process from "node:process"
import { asRefusal, errorCode } from "@makina/core/errorMessage.ts"
import { readBoundedStateFile } from "@makina/core/fsBoundedRead.ts"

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

/** Identity of a process as Linux reports it: its start time and its full command line. */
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

/** The identity of a live process, or undefined when no process has this pid. */
async function processIdentity(pid: number): Promise<ProcessIdentity | undefined> {
  if (process.platform !== "linux") {
    throw new Error(asRefusal("role process identity needs Linux /proc to verify a recorded pid"))
  }
  const stat = await readProcFile(pid, "stat", MAX_PROC_STAT_BYTES)
  if (stat === undefined) {
    return undefined
  }
  const startTime = statStartTime(stat)
  if (startTime === undefined) {
    throw new Error(asRefusal(`process ${pid} has an unreadable stat record`))
  }
  const command = await readProcFile(pid, "cmdline", MAX_PROC_CMDLINE_BYTES)
  if (command === undefined) {
    return undefined
  }
  return { startTime, commandLine: command }
}

export type { ProcessIdentity }
export { PROC_ROOT, processIdentity, statProcessGroup }

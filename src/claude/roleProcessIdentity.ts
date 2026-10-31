/**
 * Identity of a live process as Linux `/proc` reports it: the start time and command line that tell a role's
 * recorded process from a recycled pid. A platform without `/proc` fails closed rather than guessing.
 */

import { join } from "node:path"
import process from "node:process"
import { asRefusal } from "../errorMessage.ts"
import { readBoundedStateFile } from "../fsPath.ts"

const PROC_ROOT = "/proc"
/** Byte bounds for the `/proc` files read for identity; a larger file fails the read closed. */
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

export type { ProcessIdentity }
export { PROC_ROOT, processIdentity }

import { spawnSync } from "node:child_process"
import process from "node:process"
import { errorMessage } from "./errorMessage.ts"
import { hostPlatform } from "./hostPlatform.ts"

/** The Unix `kill` that signals a process group when the host's `process.kill` refuses a negative pid. */
const GROUP_KILL_PROGRAM = "/bin/kill"

/** The program that lists every process with its group and state, and the words that ask it for both. */
const PROCESS_LIST_PROGRAM = "/bin/ps"
const PROCESS_LIST_ARGUMENTS: readonly string[] = ["-A", "-o", "pgid=,stat="]
/** How long the process list may take; a list not read in time explains nothing. */
const PROCESS_LIST_TIMEOUT_MS = 5000
/** One line of the list: a process group and a state. */
const PROCESS_LIST_LINE = /^(?<group>\d+)\s+(?<state>\S+)$/u
/** The first letter of the state of a process that has ended and awaits its parent. */
const ENDED_STATE = "Z"

/**
 * What the process list says of process group `pgid`: `ended` when it has members and every one has ended and
 * awaits its parent, `none` when it has no member, `running` when one is in any other state. Any doubt answers
 * `unknown`: a list that cannot be read, or a line that is not understood.
 */
function groupMembers(pgid: number): "ended" | "none" | "running" | "unknown" {
  const listing = spawnSync(PROCESS_LIST_PROGRAM, [...PROCESS_LIST_ARGUMENTS], {
    encoding: "utf8",
    timeout: PROCESS_LIST_TIMEOUT_MS,
  })
  if (listing.status !== 0) {
    return "unknown"
  }
  const rows = listing.stdout
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "")
    .map((line) => PROCESS_LIST_LINE.exec(line)?.groups)
  if (rows.some((row) => row === undefined)) {
    return "unknown"
  }
  const states = rows.filter((row) => row?.group === String(pgid)).map((row) => row?.state ?? "")
  if (states.length === 0) {
    return "none"
  }
  if (states.every((state) => state.startsWith(ENDED_STATE))) {
    return "ended"
  }
  return "running"
}

/**
 * Sends `signal` (0 only probes) to process group `pid`, returning the failure or undefined. Bun on macOS
 * refuses a negative pid in `process.kill` (ERR_OUT_OF_RANGE), so there the group is addressed through
 * `/bin/kill`, which every Unix ships; its "No such process" reads as ESRCH, the same as `process.kill`.
 */
function deliverToProcessGroup(
  pid: number,
  signal: NodeJS.Signals | 0,
): NodeJS.ErrnoException | undefined {
  try {
    process.kill(-pid, signal)
    return undefined
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ERR_OUT_OF_RANGE") {
      return error as NodeJS.ErrnoException
    }
  }
  const result = spawnSync(GROUP_KILL_PROGRAM, ["-s", String(signal), "--", `-${pid}`], {
    encoding: "utf8",
  })
  if (result.status === 0) {
    return undefined
  }
  const stderr = (result.stderr ?? "").trim()
  const failure: NodeJS.ErrnoException = new Error(
    stderr || `${GROUP_KILL_PROGRAM} exited with status ${result.status}`,
  )
  if (stderr.includes("No such process")) {
    failure.code = "ESRCH"
  } else if (stderr.includes("Operation not permitted")) {
    failure.code = "EPERM"
  }
  return failure
}

/**
 * {@link deliverToProcessGroup}, with the one refusal macOS gives for two different groups told apart. macOS
 * answers EPERM both for a group of another user and for a group whose every member has already ended and
 * only awaits its parent. Linux takes a signal for the second, and so does this: the process list decides.
 * A group it shows with nothing left running took the signal, one it no longer shows reads as ESRCH, and
 * every other refusal stands.
 */
function sendToProcessGroup(
  pid: number,
  signal: NodeJS.Signals | 0,
): NodeJS.ErrnoException | undefined {
  const failure = deliverToProcessGroup(pid, signal)
  if (failure?.code !== "EPERM" || hostPlatform() !== "macos") {
    return failure
  }
  const members = groupMembers(pid)
  if (members === "ended") {
    return undefined
  }
  if (members === "none") {
    const gone: NodeJS.ErrnoException = new Error(`process group ${pid} has no member`)
    gone.code = "ESRCH"
    return gone
  }
  return failure
}

/**
 * Delivers `signal` to a process group; an already-empty group is success. Never throws, because
 * it runs from timer, abort and exit callbacks; returns the failure message instead.
 */
function signalProcessGroup(pid: number, signal: NodeJS.Signals): string | undefined {
  const failure = sendToProcessGroup(pid, signal)
  if (failure === undefined || failure.code === "ESRCH") {
    return undefined
  }
  return errorMessage(failure)
}

/**
 * Whether any process still belongs to process group `pgid`; a permission failure counts as alive, and so
 * does a member that has ended and still awaits its parent, on macOS as on Linux.
 */
function processGroupAlive(pgid: number): boolean {
  return sendToProcessGroup(pgid, 0)?.code !== "ESRCH"
}

export { processGroupAlive, signalProcessGroup }

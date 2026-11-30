import { spawnSync } from "node:child_process"
import process from "node:process"
import { errorMessage } from "./errorMessage.ts"

/** The Unix `kill` that signals a process group when the host's `process.kill` refuses a negative pid. */
const GROUP_KILL_PROGRAM = "/bin/kill"

/**
 * Sends `signal` (0 only probes) to process group `pid`, returning the failure or undefined. Bun on macOS
 * refuses a negative pid in `process.kill` (ERR_OUT_OF_RANGE), so there the group is addressed through
 * `/bin/kill`, which every Unix ships; its "No such process" reads as ESRCH, the same as `process.kill`.
 */
function sendToProcessGroup(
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

/** Whether any process still belongs to process group `pgid`; a permission failure counts as alive. */
function processGroupAlive(pgid: number): boolean {
  return sendToProcessGroup(pgid, 0)?.code !== "ESRCH"
}

export { processGroupAlive, signalProcessGroup }

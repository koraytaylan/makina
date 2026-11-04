/**
 * Exit statuses and the reported result of a gate: maps the raw Bash exit and the host's stop cause
 * (timeout, output overflow, interrupt) to the code, output and flags a gate returns.
 */
import { constants } from "node:os"
import { MAX_OUTPUT_BYTES } from "./runShellOutput.ts"

/** Exit code for a gate the host terminated for exceeding its deadline or output bound. */
const TERMINATED_EXIT_CODE = 124
const SPAWN_ERROR_EXIT_CODE = 127
/** Shell convention: a process killed by signal N reports 128 + N. */
const SIGNAL_EXIT_CODE_BASE = 128
const INTERRUPTED_EXIT_CODE = 130
/** Why the host stopped a gate; the first cause wins, except that interruption always reports 130. */
type StopReason = "overflow" | "timeout" | "interrupt"
/**
 * Captured gate exit status and combined output. `terminated` is set when the host or a signal ended the
 * process, or it never started, so `code` is then the host's status rather than the command's own exit.
 */
interface ShellResult {
  code: number
  output: string
  timedOut?: boolean
  terminated?: boolean
}
/** Raw Bash exit status as Node reports it; both are null until Bash has exited. */
interface ExitStatus {
  code: number | null
  exitSignal: NodeJS.Signals | null
}
/** The first stop reason sticks, except that an interrupt always replaces it. */
function firstStopReason(current: StopReason | undefined, cause: StopReason): StopReason {
  if (cause === "interrupt" || !current) {
    return cause
  }
  return current
}
/** Map the raw exit and the host's stop cause to the reported gate result. */
function shellResult(outcome: {
  code: number | null
  exitSignal: NodeJS.Signals | null
  reason: StopReason | undefined
  timeoutMs: number
  diagnostics: string[]
  text: string
}): ShellResult {
  const { code, exitSignal, reason, timeoutMs, diagnostics, text } = outcome
  const terminated = reason !== undefined || code === null
  const lines = [...diagnostics]
  let status: number
  if (reason === "interrupt") {
    status = INTERRUPTED_EXIT_CODE
  } else if (reason === "timeout") {
    status = TERMINATED_EXIT_CODE
    lines.unshift(`gate timed out after ${timeoutMs} ms; process group terminated`)
  } else if (reason === "overflow") {
    status = TERMINATED_EXIT_CODE
    lines.unshift(`gate output exceeded ${MAX_OUTPUT_BYTES} bytes; process group terminated`)
  } else if (code !== null) {
    status = code
  } else if (exitSignal) {
    status = SIGNAL_EXIT_CODE_BASE + (constants.signals[exitSignal] ?? 0)
    lines.unshift(`gate process killed by ${exitSignal}`)
  } else {
    status = SPAWN_ERROR_EXIT_CODE
  }
  return {
    code: status,
    output: [text.trim(), ...lines].filter((line) => line !== "").join("\n"),
    ...(reason === "timeout" && { timedOut: true }),
    ...(terminated && { terminated: true }),
  }
}

export type { ExitStatus, ShellResult, StopReason }
export { firstStopReason, INTERRUPTED_EXIT_CODE, SPAWN_ERROR_EXIT_CODE, shellResult }

import { failureFingerprint, type GateExecution } from "./gateFingerprint.ts"
import { byteBounded, headAndTailLines, lastLines } from "./gateResult.ts"
import { gateSlot } from "./gateSlots.ts"
import { runShell } from "./runShell.ts"
import type { Gate } from "./types.ts"

/** The start line {@link runGate} logs for one gate, naming it. */
const GATE_START_LINE = /^gate '(.+)': started in /u
/** The exit line {@link runGate} logs for one gate: its name, exit code and duration. */
const GATE_EXIT_LINE = /^gate '(.+)': exit (-?\d+) after (\d+) ms$/u

/**
 * The conversation-visible line for one of {@link runGate}'s log lines, or undefined for any other
 * line. It lives beside the producer so the two log formats cannot drift apart silently.
 */
function gateProgressLine(message: string): string | undefined {
  const started = GATE_START_LINE.exec(message)
  if (started) {
    return `Gate ${started[1]}: running`
  }
  const exited = GATE_EXIT_LINE.exec(message)
  if (exited) {
    const [, name, code, elapsed] = exited
    return code === "0"
      ? `Gate ${name}: passed in ${elapsed} ms`
      : `Gate ${name}: failed (exit ${code}) after ${elapsed} ms`
  }
  return undefined
}

/**
 * Run one gate command, rendering byte-bounded evidence from the output's head and tail
 * lines and fingerprinting a failure from its tail lines before the byte bound applies.
 * The command waits for one of the process-wide gate slots, so parallel agents
 * queue for the free slots instead of running every gate at once.
 * @throws The abort reason when `signal` aborts, so a stop is never recorded as a gate failure.
 */
async function runGate(
  gate: Gate,
  worktree: string,
  log: (message: string) => void,
  signal?: AbortSignal,
): Promise<GateExecution> {
  const release = await gateSlot(signal)
  try {
    log(`gate '${gate.name}': started in ${worktree}`)
    const started = Date.now()
    const result = await runShell(worktree, gate.command, signal, gate.timeoutMs)
    // runShell reports cancellation as exit 130; it must not consume retries or fail a task.
    signal?.throwIfAborted()
    const header = `gate '${gate.name}' (${gate.command}) -> exit ${result.code}`
    const tail = lastLines(result.output)
    const detail = byteBounded(headAndTailLines(result.output))
    let basis: string
    if (tail) {
      basis = `${header}\n${tail}`
    } else {
      basis = header
    }
    let choice4: string
    if (detail) {
      choice4 = `${header}\n${detail}`
    } else {
      choice4 = header
    }
    let choice5: Partial<{ fingerprint: string }>
    if (result.code === 0) {
      choice5 = {}
    } else {
      choice5 = { fingerprint: failureFingerprint(basis) }
    }
    const evidence = {
      passed: result.code === 0,
      output: choice4,
      ...choice5,
      timedOut: result.timedOut,
    }
    log(`gate '${gate.name}': exit ${result.code} after ${Date.now() - started} ms`)
    return { result: evidence, basis }
  } finally {
    release()
  }
}

export { gateProgressLine, runGate }

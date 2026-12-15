import { failureFingerprint, type GateExecution } from "./gateFingerprint.ts"
import { byteBounded, headAndTailLines, lastLines } from "./gateResult.ts"
import { gateSlot } from "./gateSlots.ts"
import { runShellWith } from "./runShell.ts"
import type { Gate } from "./types.ts"

/** Cancellation and the live output observer of one gate command. */
interface GateCommandOptions {
  readonly signal?: AbortSignal
  /** Each decoded chunk of the command's output as it arrives; display only. */
  readonly onOutput?: (text: string) => void
  /** Awaited when every gate slot is taken, before the command queues for one. */
  readonly onWait?: () => Promise<void> | void
  /** Called once the command holds its slot, before it runs; display only. */
  readonly onRun?: () => void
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
  { signal, onOutput, onWait, onRun }: GateCommandOptions = {},
): Promise<GateExecution> {
  const release = await gateSlot(signal, onWait)
  try {
    onRun?.()
    log(`gate '${gate.name}': started in ${worktree}`)
    const started = Date.now()
    const result = await runShellWith(worktree, gate.command, {
      signal,
      timeoutMs: gate.timeoutMs,
      onOutput,
    })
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
      terminated: result.terminated,
      durationMs: Date.now() - started,
    }
    log(`gate '${gate.name}': exit ${result.code} after ${evidence.durationMs} ms`)
    return { result: evidence, basis }
  } finally {
    release()
  }
}

export type { GateCommandOptions }
export { runGate }

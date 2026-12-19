import { failureFingerprint, type GateExecution } from "./gateFingerprint.ts"
import { byteBounded, type GateWaitDeadline, headAndTailLines } from "./gateResult.ts"
import { gateSlot } from "./gateSlots.ts"
import { journalEvent } from "./journal.ts"
import { runShellWith } from "./runShell.ts"
import { recordRunWork } from "./runTiming.ts"
import type { Gate } from "./types.ts"

/** Cancellation and the live output observer of one gate command. */
interface GateCommandOptions {
  readonly signal?: AbortSignal
  /** Each decoded chunk of the command's output as it arrives; display only. */
  readonly onOutput?: (text: string) => void
  /** Called when the command joins the queue for a gate slot. */
  readonly onWait?: (until: GateWaitDeadline) => Promise<void> | void
  /** Called once the command holds its slot, before it runs; display only. */
  readonly onRun?: () => void
}

/**
 * Run one gate command, fingerprinting failures from the runner's captured output
 * before applying the line and byte limits of published evidence.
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
  const queued = performance.now()
  const release = await gateSlot(signal, onWait, gate.timeoutMs)
  const waitMs = Math.round(performance.now() - queued)
  try {
    onRun?.()
    log(`gate '${gate.name}': started in ${worktree}`)
    const started = Date.now()
    let scratch: string | undefined
    const result = await runShellWith(worktree, gate.command, {
      signal,
      timeoutMs: gate.timeoutMs,
      onOutput,
      onScratch: (path) => {
        scratch = path
      },
    })
    // runShell reports cancellation as exit 130; it must not consume retries or fail a task.
    signal?.throwIfAborted()
    const header = `gate '${gate.name}' (${gate.command}) -> exit ${result.code}`
    let diagnostic = result.output
    if (scratch) {
      diagnostic = diagnostic.replaceAll(scratch, "<scratch>")
    }
    const basis = [header, diagnostic].filter(Boolean).join("\n")
    const detail = byteBounded(headAndTailLines(result.output))
    const passed = result.code === 0
    const evidence = {
      passed,
      output: [header, detail].filter(Boolean).join("\n"),
      ...(!passed && { fingerprint: failureFingerprint(basis) }),
      timedOut: result.timedOut,
      terminated: result.terminated,
      durationMs: Date.now() - started,
    }
    recordRunWork({ commands: 1, commandMs: evidence.durationMs, waitMs })
    journalEvent("gate.command", {
      directory: worktree,
      gate: gate.name,
      waitMs,
      ms: evidence.durationMs,
      passed,
    })
    log(`gate '${gate.name}': exit ${result.code} after ${evidence.durationMs} ms`)
    return { result: evidence, basis }
  } finally {
    release()
  }
}

export type { GateCommandOptions }
export { runGate }

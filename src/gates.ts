import { createHash } from "node:crypto"
import { runShell } from "./runShell.ts"
import type { Gate } from "./types.ts"

const MAX_GATE_OUTPUT_LINES = 40

/** Gate evidence retains failure identity separately from elapsed-time diagnostics. */
export interface GateResult {
  passed: boolean
  output: string
  fingerprint?: string
  timedOut?: boolean
}

/** Execute ordered gates until the first failure; later gates cannot accept a failed checkout. */
export async function runGates(
  gates: Gate[],
  worktree: string,
  log: (message: string) => void,
  signal?: AbortSignal,
): Promise<GateResult[]> {
  const results: GateResult[] = []
  for (const gate of gates) {
    signal?.throwIfAborted()
    log(`gate '${gate.name}': started in ${worktree}`)
    const started = Date.now()
    // biome-ignore lint/performance/noAwaitInLoops: Gate commands can depend on earlier gate effects.
    const result = await runShell(worktree, gate.command, signal, gate.timeoutMs)
    const detail = result.output.split("\n").slice(-MAX_GATE_OUTPUT_LINES).join("\n")
    const output = `gate '${gate.name}' (${gate.command}) -> exit ${result.code}${result.code === 0 ? "" : `\n${detail}`}`
    results.push({
      passed: result.code === 0,
      output,
      ...(result.code === 0
        ? {}
        : { fingerprint: createHash("sha256").update(output).digest("hex") }),
      timedOut: result.timedOut,
    })
    log(`gate '${gate.name}': exit ${result.code} after ${Date.now() - started} ms`)
    if (result.code !== 0) break
  }
  return results
}

/** An unchanged failure after a corrective pass needs intervention, not another identical retry. */
export function gateBlocker(results: GateResult[], previous?: string): string | undefined {
  const failure = results.find((result) => !result.passed)
  if (failure?.timedOut) {
    return `Gate execution deadline reached; investigate the command or explicitly configure a longer timeout_ms before resuming.\n${failure.output}`
  }
  if (failure?.fingerprint && failure.fingerprint === previous) {
    return `Repeated identical gate failure after a corrective pass; stopping without bypassing the gate or spending another worker.\n${failure.output}`
  }
  return undefined
}

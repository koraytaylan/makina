import {
  checkoutSnapshot,
  type SharedGitState,
  sharedGitState,
  sharedGitStateChanges,
} from "./checkoutSnapshot.ts"
import { runShell } from "./runShell.ts"
import type { Gate } from "./types.ts"
import { failureFingerprint, reusableProof, verifiedGate } from "./verification.ts"

const MAX_GATE_OUTPUT_LINES = 40

/**
 * Gate evidence: `output` keeps the raw diagnostics, while a failure's `fingerprint`
 * hashes them with timestamps and durations normalized, so identity ignores timing.
 */
export interface GateResult {
  passed: boolean
  output: string
  fingerprint?: string
  timedOut?: boolean
  reused?: boolean
}

/** One ordered gate about to run, exposed for bounded progress reporting. */
export interface GateProgress {
  index: number
  total: number
  gate: Gate
}

/** Optional cancellation and observation for one ordered gate sweep. */
export interface GateRunOptions {
  signal?: AbortSignal
  onProgress?: (progress: GateProgress) => void
}

/** Execute ordered gates until the first failure; later gates cannot accept a failed checkout. */
export async function runGates(
  gates: Gate[],
  worktree: string,
  log: (message: string) => void,
  options: GateRunOptions = {},
): Promise<GateResult[]> {
  const { signal, onProgress } = options
  const results: GateResult[] = []
  const prepared = new Set<string>()
  for (const [offset, gate] of gates.entries()) {
    signal?.throwIfAborted()
    onProgress?.({ index: offset + 1, total: gates.length, gate })
    // biome-ignore lint/performance/noAwaitInLoops: Gate commands can depend on earlier gate effects.
    const result = await preparedGate(gate, worktree, log, { prepared, signal })
    if (result.reused) log(`gate '${gate.name}': reused host proof for identical declared inputs`)
    results.push(result)
    if (!result.passed) break
  }
  return results
}

/**
 * Prepare and verify one gate. An identical cached host proof executes nothing, so it
 * skips preparation entirely; otherwise setup runs first and the proof key is computed
 * afresh afterwards, because setup may change ignored files that are declared inputs.
 */
async function preparedGate(
  gate: Gate,
  worktree: string,
  log: (message: string) => void,
  options: { prepared: Set<string>; signal?: AbortSignal },
): Promise<GateResult> {
  const { prepared, signal } = options
  const reused = await reusableProof(gate, worktree, signal)
  if (reused) return reused
  const preparationEvidence: string[] = []
  const setupResults = await (gate.setup ?? []).reduce(
    async (previous, setup) => {
      const failure = await previous
      const key = JSON.stringify(setup)
      if (failure || prepared.has(key)) return failure
      signal?.throwIfAborted()
      const before = await preparationState(worktree)
      const result = await executeGate(setup, worktree, log, signal)
      const violation = preparationViolation(before, await preparationState(worktree))
      if (violation) {
        const output = `${result.output}\nPreparation '${setup.name}' changed ${violation}; only ignored dependency/build output is allowed.`
        return {
          ...result,
          passed: false,
          output,
          fingerprint: failureFingerprint(output),
        }
      }
      if (!result.passed) return result
      prepared.add(key)
      preparationEvidence.push(result.output)
    },
    Promise.resolve(undefined as GateResult | undefined),
  )
  if (setupResults) return setupResults
  const result = await verifiedGate(
    gate,
    worktree,
    () => executeGate(gate, worktree, log, signal),
    signal,
  )
  return preparationEvidence.length
    ? { ...result, output: `${preparationEvidence.join("\n")}\n${result.output}` }
    : result
}

interface PreparationState {
  checkout: string
  shared: SharedGitState
}

/**
 * Everything setup must leave untouched: the checkout itself and the refs,
 * config, hooks and info a linked worktree shares with its source repository.
 */
async function preparationState(worktree: string): Promise<PreparationState> {
  const [checkout, shared] = await Promise.all([
    checkoutSnapshot(worktree),
    sharedGitState(worktree),
  ])
  return { checkout, shared }
}

/** Name what a setup command changed, or nothing when it stayed within ignored output. */
function preparationViolation(
  before: PreparationState,
  after: PreparationState,
): string | undefined {
  const violations = [
    ...(before.checkout === after.checkout ? [] : ["project files or checkout Git state"]),
    ...sharedGitStateChanges(before.shared, after.shared).map((change) => `shared Git ${change}`),
  ]
  return violations.length ? violations.join("; ") : undefined
}

/**
 * Run one gate command and render its bounded evidence.
 * @throws The abort reason when `signal` aborts, so a stop is never recorded as a gate failure.
 */
async function executeGate(
  gate: Gate,
  worktree: string,
  log: (message: string) => void,
  signal?: AbortSignal,
): Promise<GateResult> {
  log(`gate '${gate.name}': started in ${worktree}`)
  const started = Date.now()
  const result = await runShell(worktree, gate.command, signal, gate.timeoutMs)
  // runShell reports cancellation as exit 130; it must not consume retries or fail a task.
  signal?.throwIfAborted()
  const detail = result.output.split("\n").slice(-MAX_GATE_OUTPUT_LINES).join("\n")
  const output = `gate '${gate.name}' (${gate.command}) -> exit ${result.code}${detail ? `\n${detail}` : ""}`
  const evidence = {
    passed: result.code === 0,
    output,
    ...(result.code === 0 ? {} : { fingerprint: failureFingerprint(output) }),
    timedOut: result.timedOut,
  }
  log(`gate '${gate.name}': exit ${result.code} after ${Date.now() - started} ms`)
  return evidence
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

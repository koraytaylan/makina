import { failedExecution } from "./gateFingerprint.ts"
import {
  checkedGate,
  preparationState,
  preparationViolation,
  verifiedSweepSnapshot,
  verifySweepInputs,
} from "./gateGuard.ts"
import { commandOptions, type SweepReporter, sweepReporter } from "./gateProgress.ts"
import { type GateResult, type GateRunOptions, gateCommandFailed } from "./gateResult.ts"
import { type GateCommandOptions, runGate } from "./gateRun.ts"
import { journalTiming } from "./journal.ts"
import { noop } from "./noop.ts"
import { sweepInputReader } from "./proofDigest.ts"
import { recordRunWork } from "./runTiming.ts"
import { findSequentially } from "./sequential.ts"
import type { Gate } from "./types.ts"
import { coordinatedPreparation, type PreparedProof } from "./verificationRegistry.ts"
import { reusableProof, type VerifiedGateOptions, verifiedGate } from "./verifiedGate.ts"

/** A writable observer may change even an ignored input between two cache hits. */
function lookupInputReader(
  worktree: string,
  { rejectCheckoutChanges, bypassCache, signal }: GateRunOptions,
  readOnly: boolean,
): ReturnType<typeof sweepInputReader> | undefined {
  if (rejectCheckoutChanges && !bypassCache && readOnly) {
    return sweepInputReader(worktree, signal)
  }
}

/**
 * Execute ordered gates until the first failure the caller cannot continue past.
 * A host violation always ends the sweep.
 */
async function runGates(
  gates: Gate[],
  worktree: string,
  log: (message: string) => void,
  options: GateRunOptions = {},
): Promise<GateResult[]> {
  const { signal, onProgress, onResult, onRunning, continueAfterFailure } = options
  const { rejectCheckoutChanges = false, bypassCache = false } = options
  const started = performance.now()
  const results: GateResult[] = []
  const inputDigests = options.inputDigests ?? new Map<number, string>()
  inputDigests.clear()
  const readOnly =
    options.readOnlyObservers ?? (!(onProgress || onResult || onRunning) && log === noop)
  const lookupInputs = lookupInputReader(worktree, options, readOnly)
  const prepared = new Set<string>()
  let snapshot: string | undefined
  onSnapshot(options.initialSnapshot)
  function onSnapshot(next: string | undefined): void {
    if (rejectCheckoutChanges) {
      snapshot ??= next
    }
  }
  // Gate commands can depend on earlier gate effects, so they run in order.
  await findSequentially(gates, async (gate, offset) => {
    signal?.throwIfAborted()
    const reporter = sweepReporter(onProgress, gates, offset, onRunning)
    await reporter.announce("gate", gate.name, gate.command)
    const result = await coordinatedGate(gate, worktree, log, {
      prepared,
      readOnly: readOnly && rejectCheckoutChanges,
      lookupInputs,
      signal,
      rejectCheckoutChanges,
      bypassCache,
      reporter,
      ...((!bypassCache || readOnly) && { snapshot }),
      onSnapshot,
      onDigest: (digest) => {
        if (rejectCheckoutChanges && gate.inputs) {
          inputDigests.set(offset, digest)
        }
      },
    })
    if (result.reused) {
      log(`gate '${gate.name}': reused host proof for identical inputs`)
    }
    results.push(result)
    onResult?.(gate, result)
    if (!canContinue(result, continueAfterFailure)) {
      return result
    }
  })
  lookupInputs?.clear()
  await verifySweepInputs(gates, results, worktree, { signal, inputDigests, onResult })
  // Verify the shared checkout baseline at acceptance, including when every gate reused a proof.
  if (snapshot !== undefined) {
    snapshot = await verifiedSweepSnapshot(worktree, snapshot, { gates, results }, options)
  }
  options.onFinalSnapshot?.(snapshot)
  const reused = results.filter((result) => result.reused).length
  recordRunWork({ reused })
  journalTiming("gate.sweep", worktree, started, { checked: results.length, reused })
  return results
}

function canContinue(result: GateResult, policy: GateRunOptions["continueAfterFailure"]): boolean {
  return (
    result.passed ||
    (policy === true && !result.violation) ||
    (policy === "command" && gateCommandFailed(result))
  )
}

async function runSetupCommands(
  setupCommands: readonly Gate[],
  worktree: string,
  log: (message: string) => void,
  options: PreparedGateOptions,
): Promise<{
  readonly failure?: GateResult
  readonly evidence: readonly string[]
  readonly snapshot?: string
}> {
  const { prepared, signal, reporter } = options
  const evidence: string[] = []
  let snapshot: string | undefined
  if (options.readOnly) {
    ;({ snapshot } = options)
  }
  const failure = await findSequentially(
    setupCommands,
    async (setup): Promise<GateResult | undefined> => {
      const key = JSON.stringify(setup)
      if (prepared.has(key)) {
        return
      }
      signal?.throwIfAborted()
      await reporter.announce("setup", setup.name, setup.command)
      const before = await preparationState(worktree, signal, snapshot)
      const execution = await runGate(setup, worktree, log, {
        signal,
        ...commandOptions(reporter, "setup", setup.name, setup.command),
      })
      const after = await preparationState(worktree, signal)
      const violation = preparationViolation(before, after)
      if (violation) {
        const message = `Preparation '${setup.name}' changed ${violation}; only ignored dependency/build output is allowed.`
        return failedExecution(execution, message).result
      }
      if (!execution.result.passed) {
        return { ...execution.result, preparation: true }
      }
      if (options.readOnly) {
        snapshot = after.checkout
      }
      prepared.add(key)
      evidence.push(execution.result.output)
    },
  )
  return { failure, evidence, snapshot }
}

interface PreparedGateOptions {
  readOnly: boolean
  prepared: Set<string>
  lookupInputs?: ReturnType<typeof sweepInputReader>
  signal?: AbortSignal
  rejectCheckoutChanges: boolean
  bypassCache: boolean
  reporter: SweepReporter
  snapshot?: string
  onDigest: (digest: string) => void
  onSnapshot: (snapshot: string | undefined) => void
}

/** Reserve setup and execution together. Setup may change the digest, so a waiter keys any proof afresh. */
function coordinatedGate(
  gate: Gate,
  worktree: string,
  log: (message: string) => void,
  options: PreparedGateOptions,
): Promise<GateResult> {
  if (!(options.rejectCheckoutChanges && !options.bypassCache && gate.setup?.length)) {
    return preparedGate(gate, worktree, log, options)
  }
  const { signal, reporter } = options
  return coordinatedPreparation(
    gate,
    worktree,
    async (waited) => {
      let digest: string | undefined
      let { snapshot } = options
      if (waited) {
        options.lookupInputs?.clear()
        snapshot = undefined
      }
      const result = await preparedGate(gate, worktree, log, {
        ...options,
        snapshot,
        previous: waited?.proof,
        onDigest: (value) => {
          digest = value
          options.onDigest(value)
        },
      })
      return { result, digest }
    },
    {
      signal,
      onWait: () =>
        reporter.waiting("gate", gate.name, gate.command, "waiting for verification of this gate"),
    },
  )
}

/**
 * Prepare and verify one gate. An identical cached host proof executes nothing, so it
 * skips preparation entirely; otherwise setup runs first and the proof key is computed
 * afresh afterwards, because setup may change ignored files that are declared inputs.
 * When every setup command was already prepared earlier in the sweep, nothing ran since
 * the lookup, so its digest is reused rather than hashing the input closure again.
 */
async function preparedGate(
  gate: Gate,
  worktree: string,
  log: (message: string) => void,
  options: PreparedGateOptions & { previous?: PreparedProof },
): Promise<GateResult> {
  const { signal, rejectCheckoutChanges, bypassCache, reporter, snapshot, onSnapshot, previous } =
    options
  const proof = { signal, checked: rejectCheckoutChanges, precomputedSnapshot: snapshot }
  let lookup: Awaited<ReturnType<typeof reusableProof>> = {}
  if (!bypassCache) {
    lookup = await reusableProof(gate, worktree, {
      ...proof,
      readInputs: options.lookupInputs?.read,
    })
    onSnapshot(lookup.snapshot)
    if (lookup.proof && lookup.digest !== undefined) {
      options.onDigest(lookup.digest)
      return lookup.proof
    }
    // A miss may run setup, execute a command or wait for a concurrent proof.
    options.lookupInputs?.clear()
    if (
      previous &&
      !previous.result.passed &&
      lookup.digest !== undefined &&
      previous.digest === lookup.digest
    ) {
      return previous.result
    }
  }
  const setup = await runSetupCommands(gate.setup ?? [], worktree, log, {
    ...options,
    snapshot: lookup.snapshot ?? snapshot,
  })
  if (setup.failure) {
    return { ...setup.failure, preparation: true }
  }
  const resultProof: VerifiedGateOptions = {
    signal,
    checked: rejectCheckoutChanges,
    bypassCache,
    onAfterSnapshot: onSnapshot,
    onDigest: options.onDigest,
  }
  if (setup.evidence.length > 0) {
    // Setup can change ignored inputs. Only its checked checkout snapshot survives.
    resultProof.precomputedSnapshot = setup.snapshot
    await reporter.announce("gate", gate.name, gate.command)
  } else if (bypassCache || lookup.digest !== undefined) {
    resultProof.precomputedDigest = lookup.digest
    resultProof.precomputedSnapshot = lookup.snapshot ?? snapshot
  }
  const result = await runOrVerifyGate(gate, worktree, log, {
    gateOptions: { signal, ...commandOptions(reporter, "gate", gate.name, gate.command) },
    resultProof,
  })
  if (setup.evidence.length > 0) {
    return { ...result, output: `${setup.evidence.join("\n")}\n${result.output}` }
  }
  return result
}

async function runOrVerifyGate(
  gate: Gate,
  worktree: string,
  log: (message: string) => void,
  options: {
    gateOptions: GateCommandOptions
    resultProof: VerifiedGateOptions
  },
): Promise<GateResult> {
  const { gateOptions, resultProof } = options
  // Witness actions may write files. Fresh checked gates still have to prove their inputs.
  if (resultProof.bypassCache && !resultProof.checked) {
    return (await runGate(gate, worktree, log, gateOptions)).result
  }
  return verifiedGate(
    gate,
    worktree,
    (checkout) => {
      if (resultProof.checked) {
        return checkedGate(gate, worktree, log, { ...gateOptions, proof: checkout })
      }
      return runGate(gate, worktree, log, gateOptions)
    },
    resultProof,
  )
}

export { runGates }

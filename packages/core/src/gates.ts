import { failedExecution } from "./gateFingerprint.ts"
import {
  checkedGate,
  preparationState,
  preparationViolation,
  type SweepProof,
  sweepGuard,
} from "./gateGuard.ts"
import { commandOptions, type SweepReporter, sweepDeadline, sweepReporter } from "./gateProgress.ts"
import { type GateResult, type GateRunOptions, gateCommandFailed } from "./gateResult.ts"
import { type GateCommandOptions, runGate } from "./gateRun.ts"
import { journalTiming } from "./journal.ts"
import { noop } from "./noop.ts"
import { proofEnvironment, sweepInputReader } from "./proofDigest.ts"
import { GLOB_METACHARACTER } from "./proofInputs.ts"
import { recordRunWork } from "./runTiming.ts"
import { findSequentially } from "./sequential.ts"
import { sha256Hex } from "./sha256.ts"
import type { FileObserver } from "./snapshotMeasurements.ts"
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
  const results: GateResult[] = []
  const readOnly =
    options.readOnlyObservers ?? (!(onProgress || onResult || onRunning) && log === noop)
  const lookupInputs = lookupInputReader(worktree, options, readOnly)
  let onFile: FileObserver | undefined
  if (
    lookupInputs &&
    gates.some((gate) => gate.inputs?.some((input) => GLOB_METACHARACTER.test(input)))
  ) {
    ;({ onFile } = lookupInputs)
  }
  const pass = await options.beforePass?.(onFile)
  let { initialSnapshot } = options
  if (typeof pass === "string") {
    initialSnapshot = pass
  }
  const started = performance.now()
  const activity = sweepDeadline(signal)
  using preparation = coordinatedPreparation(worktree, signal, activity.read)
  const guard = sweepGuard(worktree, { ...options, initialSnapshot }, readOnly)
  // Gate commands can depend on earlier gate effects, so they run in order.
  await findSequentially(gates, async (gate, offset) => {
    signal?.throwIfAborted()
    const reporter = sweepReporter(gates, offset, { onProgress, onRunning }, activity)
    await reporter.announce("gate", gate.name, gate.command)
    const result = await coordinatedGate(gate, worktree, log, {
      preparation,
      readOnly: readOnly && rejectCheckoutChanges,
      lookupInputs,
      signal,
      rejectCheckoutChanges,
      bypassCache,
      reporter,
      ...guard.forGate(gate, offset),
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
  await guard.finish(gates, results)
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
  const { signal, reporter } = options
  const { prepared } = options.preparation
  const evidence: string[] = []
  let snapshot: string | undefined
  if (options.readOnly) {
    ;({ snapshot } = options)
  }
  const failure = await findSequentially(
    setupCommands,
    async (setup): Promise<GateResult | undefined> => {
      const setupKey = async () => {
        const environment = await proofEnvironment(worktree, [setup])
        return { key: sha256Hex(JSON.stringify([setup, environment])), bypass: environment.bypass }
      }
      const { key, bypass } = await setupKey()
      if (!bypass && prepared.has(key)) {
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
      if ((await setupKey()).key !== key) {
        return failedExecution(
          execution,
          `Preparation '${setup.name}' changed the verification environment. Run it again.`,
        ).result
      }
      if (options.readOnly) {
        snapshot = after.checkout
      }
      if (!bypass) {
        prepared.add(key)
      }
      evidence.push(execution.result.output)
    },
  )
  return { failure, evidence, snapshot }
}

interface PreparedGateOptions extends SweepProof {
  readOnly: boolean
  preparation: ReturnType<typeof coordinatedPreparation>
  lookupInputs?: ReturnType<typeof sweepInputReader>
  signal?: AbortSignal
  rejectCheckoutChanges: boolean
  bypassCache: boolean
  reporter: SweepReporter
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
  return options.preparation.run(
    gate,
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
    options.reporter.waitingForPreparation,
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
  let afterInputs: VerifiedGateOptions["afterInputs"]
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
    afterInputs = options.lookupInputs?.afterCommand(gate)
    if (lookup.digest !== undefined && previous?.digest === lookup.digest) {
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
    onAfterSnapshot: options.onAfterSnapshot,
    afterInputs,
    onDigest: options.onDigest,
    onProofWait: reporter.waitingForProof,
    deadline: reporter.deadline,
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

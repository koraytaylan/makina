import { checkoutSnapshot } from "./checkoutSnapshot.ts"
import { errorMessage } from "./errorMessage.ts"
import { failedExecution } from "./gateFingerprint.ts"
import type { GateResult, GateRunOptions } from "./gateResult.ts"
import { type GateCommandOptions, runGate } from "./gateRun.ts"
import { changedPathListing } from "./gitStatus.ts"
import { type CheckoutProofRead, proofRead, sweepInputReader } from "./proofDigest.ts"
import { forEachSequentially } from "./sequential.ts"
import {
  realOrListedPath,
  SHARED_CONTROL_CHANGE,
  type SharedGitState,
  sharedControlDigest,
  sharedGitState,
  sharedGitStateChanges,
  sharedHostScratchRoot,
} from "./sharedGitState.ts"
import type { FileObserver, RegularFileHash } from "./snapshotMeasurements.ts"
import type { Gate } from "./types.ts"
import type { ProofCheckout, VerifiedExecution } from "./verifiedGate.ts"

/**
 * What a checked gate must leave untouched: its checkout and the shared Git control files, and
 * the proof's read of the checkout the snapshot came from, when the proof's reader took it.
 */
interface GateGuardState {
  checkout: string
  control: string
  read?: CheckoutProofRead
}

/** One snapshot of a checkout, through its proof's reader when there is one, so the proof can key the same read. */
async function guardRead(
  worktree: string,
  proof: ProofCheckout | undefined,
  signal?: AbortSignal,
  onFile?: FileObserver,
): Promise<{ snapshot: string; read?: CheckoutProofRead }> {
  if (proof === undefined) {
    return { snapshot: await checkoutSnapshot(worktree, signal) }
  }
  const read = await proof.read(onFile)
  return { snapshot: read.snapshot, read }
}

async function gateGuardState(
  worktree: string,
  snapshot: () => Promise<{ snapshot: string; read?: CheckoutProofRead }>,
): Promise<GateGuardState> {
  const [checkout, control] = await Promise.all([snapshot(), sharedControlDigest(worktree)])
  return { checkout: checkout.snapshot, control, read: checkout.read }
}

/**
 * Execute one gate command and fail it when it changed project files, checkout
 * Git state, or the {@link SHARED_CONTROL_CHANGE} that every linked worktree
 * shares, naming that gate: a gate may write only ignored output, so a mutating
 * gate fails its own proof instead of leaving byproducts to be blamed on a later
 * role or silently changing how Git behaves in other checkouts.
 * This check does not undo the change: on the task path the
 * byproducts stay for the retried developer to remove or commit as reviewed
 * implementation work, and only the integration path restores a checkout that
 * was clean before its gates ran.
 * Shared refs are deliberately not compared, because concurrent host work and the
 * user's own fetches or stashes legitimately move them while a gate runs.
 *
 * `options.proof`, the checkout its verified proof gives it (verifiedGate.ts), must read `worktree`
 * itself. Its unchanged sweep baseline stands for the checkout before the command. The fresh
 * read after the command goes back to the proof, so checkout-keyed gates can reuse that read.
 */
async function checkedGate(
  gate: Gate,
  worktree: string,
  log: (message: string) => void,
  options: GateCommandOptions & { proof?: ProofCheckout } = {},
): Promise<VerifiedExecution> {
  const { proof, ...commandOptions } = options
  const fresh = () => guardRead(worktree, proof, options.signal)
  const known = proof?.before
  let first = fresh
  if (known !== undefined) {
    first = () => Promise.resolve({ snapshot: known })
  }
  const before = await gateGuardState(worktree, first)
  const run = await runGate(gate, worktree, log, commandOptions)
  const after = await gateGuardState(worktree, () =>
    guardRead(worktree, proof, options.signal, proof?.onAfterFile),
  )
  let choice: string[]
  if (after.checkout === before.checkout) {
    choice = []
  } else {
    choice = [await checkoutViolation(gate, worktree)]
  }
  let choice2: string[]
  if (after.control === before.control) {
    choice2 = []
  } else {
    choice2 = [
      `gate '${gate.name}' changed the shared ${SHARED_CONTROL_CHANGE}; gates may write only ignored output.`,
    ]
  }
  const violations = [...choice, ...choice2]
  if (violations.length === 0) {
    return { ...run, after: after.read }
  }
  log(`gate '${gate.name}': changed project files or Git state`)
  return { ...failedExecution(run, ...violations), after: after.read }
}

/** Describe a checkout change by gate name with a locale-independent status listing. */
async function checkoutViolation(gate: Gate, worktree: string): Promise<string> {
  const paths = await changedPathListing(worktree)
  return `gate '${gate.name}' changed project files or Git state; gates may write only ignored output.\nCheckout status after the gate:\n${paths.join("\n") || "(Git lists no changes)"}`
}

interface PreparationState {
  checkout: string
  shared: SharedGitState
  /** The setup checkout's resolved path, whose own branch is never exempt as owned elsewhere. */
  guarded: string
  /**
   * Shared build root ({@link sharedHostScratchRoot}) holding every checkout's
   * build directory, under which the host disposable scratch checkouts of any
   * worktree of the repository live.
   */
  hostScratch: string
}

/**
 * Everything setup must leave untouched: the checkout itself and the refs,
 * {@link SHARED_CONTROL_CHANGE} and worktree registrations a linked worktree
 * shares with its source repository. The shared build root identifies
 * concurrent host disposable checkouts rooted at any worktree, whose detached
 * registrations are never attributed to setup; every other detached
 * registration added or removed by setup is reported.
 */
async function preparationState(
  worktree: string,
  signal?: AbortSignal,
  baseline?: string,
): Promise<PreparationState> {
  const [checkout, shared, guarded, hostScratch] = await Promise.all([
    baseline ?? checkoutSnapshot(worktree, signal, "setup"),
    sharedGitState(worktree),
    realOrListedPath(worktree),
    sharedHostScratchRoot(),
  ])
  return { checkout, shared, guarded, hostScratch }
}

/** Name what a setup command changed, or nothing when it stayed within ignored output. */
function preparationViolation(
  before: PreparationState,
  after: PreparationState,
): string | undefined {
  let choice3: string[]
  if (before.checkout === after.checkout) {
    choice3 = []
  } else {
    choice3 = ["project files or checkout Git state"]
  }
  const violations = [
    ...choice3,
    ...sharedGitStateChanges(before.shared, after.shared, before.guarded, before.hostScratch).map(
      (change) => `shared Git ${change}`,
    ),
  ]
  if (violations.length > 0) {
    return violations.join("; ")
  }
  return undefined
}

/** Even a failing command can change a passed gate's ignored inputs or tools, which must block fixes. */
async function verifySweepInputs(
  gates: readonly Gate[],
  results: GateResult[],
  worktree: string,
  { inputDigests, signal, onResult, initialSnapshot }: GateRunOptions,
): Promise<ReadonlyMap<string, RegularFileHash> | undefined> {
  if (!inputDigests?.size) {
    return
  }
  const { read, clear, observed } = sweepInputReader(worktree, signal)
  await forEachSequentially(inputDigests, async ([index, digest]) => {
    const gate = gates[index]
    const result = results[index]
    if (!(gate && result?.passed)) {
      return
    }
    let change = "Verification environment changed during the gate sweep"
    try {
      let current: string
      if (gate.inputs) {
        change = "Declared verification inputs changed during the gate sweep"
        current = (await read(gate)).digest
      } else {
        // The checkout guard checks the tree separately. Re-key its baseline with the current tools.
        current = (await proofRead(gate, worktree, signal, initialSnapshot)).digest
      }
      if (current === digest) {
        return
      }
    } catch (error) {
      signal?.throwIfAborted()
      change += `: ${errorMessage(error)}`
    }
    const failure = failedExecution(
      { result, basis: result.output },
      `${change}. Run '${gate.name}' again on the current inputs.`,
    ).result
    results[index] = failure
    clear()
    onResult?.(gate, failure)
  })
  return observed
}

interface SweepProof {
  snapshot?: string
  onDigest: (digest: string) => void
  onSnapshot: (snapshot: string | undefined) => void
  onAfterSnapshot: (snapshot: string) => void
}

/** A checked sweep keeps its first snapshot even when waiting for another proof resets a gate's own baseline. */
function sweepGuard(worktree: string, options: GateRunOptions, readOnly: boolean) {
  const { rejectCheckoutChanges, bypassCache, signal, onResult } = options
  const inputDigests = options.inputDigests ?? new Map<number, string>()
  inputDigests.clear()
  let baseline: string | undefined
  let finalRead: string | undefined
  let declaredInputs = false
  function onSnapshot(next: string | undefined) {
    if (rejectCheckoutChanges) {
      baseline ??= next
    }
  }
  onSnapshot(options.initialSnapshot)
  return {
    forGate(gate: Gate, offset: number): SweepProof {
      // A cached tail, writable observer or intervening declared-input read needs its own scan.
      finalRead = undefined
      return {
        ...((!bypassCache || readOnly) && { snapshot: baseline }),
        onSnapshot,
        onAfterSnapshot(after) {
          onSnapshot(after)
          if (readOnly && !declaredInputs) {
            finalRead = after
          }
        },
        onDigest(digest) {
          if (rejectCheckoutChanges) {
            declaredInputs ||= gate.inputs !== undefined
            inputDigests.set(offset, digest)
          }
        },
      }
    },
    async finish(gates: readonly Gate[], results: GateResult[]) {
      const observed = await verifySweepInputs(gates, results, worktree, {
        signal,
        inputDigests,
        initialSnapshot: baseline,
        onResult,
      })
      if (baseline !== undefined) {
        baseline = await verifiedSweepSnapshot(
          worktree,
          baseline,
          { gates, results, finalRead, observed },
          options,
        )
      }
      options.onFinalSnapshot?.(baseline)
    },
  }
}

/** Invalidate and report the final result when the checkout no longer matches the sweep’s first read. */
async function verifiedSweepSnapshot(
  worktree: string,
  baseline: string,
  {
    gates,
    results,
    finalRead,
    observed,
  }: {
    gates: readonly Gate[]
    results: GateResult[]
    finalRead?: string
    observed?: ReadonlyMap<string, RegularFileHash>
  },
  { signal, onResult }: GateRunOptions,
): Promise<string | undefined> {
  const last = results.at(-1)
  if (!(last && results.every((result) => result.passed))) {
    return undefined
  }
  signal?.throwIfAborted()
  const current =
    finalRead ?? (await checkoutSnapshot(worktree, signal, "acceptance", { observed }))
  if (current === baseline) {
    return current
  }
  const failure = failedExecution(
    { result: last, basis: last.output },
    "The checkout changed during the gate sweep. Run the checks again on the current checkout.",
  ).result
  const index = results.length - 1
  results[index] = failure
  const gate = gates[index]
  if (gate) {
    onResult?.(gate, failure)
  }
  return undefined
}

export type { SweepProof }
export { checkedGate, preparationState, preparationViolation, sweepGuard, verifySweepInputs }

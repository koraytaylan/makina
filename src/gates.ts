import { checkoutSnapshot } from "./checkoutSnapshot.ts"
import { changedPathListing } from "./git.ts"
import { runShell } from "./runShell.ts"
import { findSequentially } from "./sequential.ts"
import {
  realOrListedPath,
  SHARED_CONTROL_CHANGE,
  type SharedGitState,
  sharedControlDigest,
  sharedGitState,
  sharedGitStateChanges,
  sharedHostScratchRoot,
} from "./sharedGitState.ts"
import type { Gate } from "./types.ts"
import { isUtf8Continuation } from "./utf8.ts"
import {
  failedExecution,
  failureFingerprint,
  type GateExecution,
  reusableProof,
  verifiedGate,
} from "./verification.ts"

const MAX_GATE_OUTPUT_LINES = 40
/** Byte bound on retained gate evidence, so one enormous line cannot flood prompts or checkpoints. */
const MAX_GATE_OUTPUT_BYTES = 65_536

/**
 * Gate evidence: `output` keeps the raw diagnostics, while a failure's `fingerprint`
 * hashes them with timestamps and durations normalized, so identity ignores timing.
 */
interface GateResult {
  passed: boolean
  output: string
  fingerprint?: string
  timedOut?: boolean
  reused?: boolean
  /** A failure the caller proved pre-existing, so it is reported but not charged to the checkout. */
  preExisting?: boolean
  /**
   * The host itself failed this proof (a changed checkout or shared Git state, or
   * unkeyable or changed inputs); such a failure is never excused as pre-existing.
   */
  violation?: boolean
  /** The gate's setup failed, so the gate command itself never ran. */
  preparation?: boolean
}

/** One ordered gate about to run, exposed for bounded progress reporting. */
interface GateProgress {
  index: number
  total: number
  gate: Gate
}

/** Optional cancellation and observation for one ordered gate sweep. */
interface GateRunOptions {
  signal?: AbortSignal
  onProgress?: (progress: GateProgress) => void
  /**
   * Fail the first gate command that changes project files or checkout Git
   * state, naming it. Proof sweeps whose gates may write only ignored output
   * set this; witness runs whose architect actions legitimately create
   * project files (such as an initial lockfile) leave it unset.
   */
  rejectCheckoutChanges?: boolean
  /**
   * Judge a failed gate once more: a returned result replaces the failure (a
   * pre-existing failure the checkout did not cause), and the sweep continues
   * when it passes; undefined keeps the failure. A timeout, a failed setup or a
   * host-detected violation is never offered for excuse.
   */
  excuse?: (gate: Gate, failure: GateResult) => Promise<GateResult | undefined>
}

/** Execute ordered gates until the first failure; later gates cannot accept a failed checkout. */
async function runGates(
  gates: Gate[],
  worktree: string,
  log: (message: string) => void,
  options: GateRunOptions = {},
): Promise<GateResult[]> {
  const { signal, onProgress, rejectCheckoutChanges = false, excuse } = options
  const results: GateResult[] = []
  const prepared = new Set<string>()
  // Gate commands can depend on earlier gate effects, so they run in order.
  await findSequentially(gates, async (gate, offset) => {
    signal?.throwIfAborted()
    onProgress?.({ index: offset + 1, total: gates.length, gate })
    const proved = await preparedGate(gate, worktree, log, {
      prepared,
      signal,
      rejectCheckoutChanges,
    })
    const excusable = !(proved.passed || proved.timedOut || proved.violation || proved.preparation)
    const result = (excusable && (await excuse?.(gate, proved))) || proved
    if (result.reused) {
      log(`gate '${gate.name}': reused host proof for identical inputs`)
    }
    results.push(result)
    if (result.passed) {
      return
    }
    return result
  })
  return results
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
  options: { prepared: Set<string>; signal?: AbortSignal; rejectCheckoutChanges: boolean },
): Promise<GateResult> {
  const { prepared, signal, rejectCheckoutChanges } = options
  const proof = { signal, checked: rejectCheckoutChanges }
  const lookup = await reusableProof(gate, worktree, proof)
  if (lookup.proof) {
    return lookup.proof
  }
  const preparationEvidence: string[] = []
  let preparationRan = false
  const setupFailure = await findSequentially(
    gate.setup ?? [],
    async (setup): Promise<GateResult | undefined> => {
      const key = JSON.stringify(setup)
      if (prepared.has(key)) {
        return
      }
      signal?.throwIfAborted()
      preparationRan = true
      const before = await preparationState(worktree)
      const execution = await runGate(setup, worktree, log, signal)
      const violation = preparationViolation(before, await preparationState(worktree))
      if (violation) {
        const message = `Preparation '${setup.name}' changed ${violation}; only ignored dependency/build output is allowed.`
        return failedExecution(execution, message).result
      }
      if (!execution.result.passed) {
        return { ...execution.result, preparation: true }
      }
      prepared.add(key)
      preparationEvidence.push(execution.result.output)
    },
  )
  if (setupFailure) {
    return { ...setupFailure, preparation: true }
  }
  let resultProof: typeof proof | (typeof proof & { precomputedDigest: string }) = proof
  if (!(preparationRan || lookup.digest === undefined)) {
    resultProof = { ...proof, precomputedDigest: lookup.digest }
  }
  const result = await verifiedGate(
    gate,
    worktree,
    () => {
      if (rejectCheckoutChanges) {
        return checkedGate(gate, worktree, log, signal)
      }
      return runGate(gate, worktree, log, signal)
    },
    resultProof,
  )
  if (preparationEvidence.length > 0) {
    return { ...result, output: `${preparationEvidence.join("\n")}\n${result.output}` }
  }
  return result
}

/** What a checked gate must leave untouched: its checkout and the shared Git control files. */
interface GateGuardState {
  checkout: string
  control: string
}

async function gateGuardState(worktree: string): Promise<GateGuardState> {
  const [checkout, control] = await Promise.all([
    checkoutSnapshot(worktree),
    sharedControlDigest(worktree),
  ])
  return { checkout, control }
}

/**
 * Execute one gate command and fail it when it changed project files, checkout
 * Git state, or the {@link SHARED_CONTROL_CHANGE} that every linked worktree
 * shares, naming that gate: a gate may write only ignored output, so a mutating
 * gate fails its own proof instead of leaving byproducts to be blamed on a later
 * role or silently changing how Git (including the host's own commit hooks)
 * behaves in other checkouts. This check does not undo the change: on the task path the
 * byproducts stay for the retried developer to remove or commit as reviewed
 * implementation work, and only the integration path restores a checkout that
 * was clean before its gates ran.
 * Shared refs are deliberately not compared, because concurrent host work and the
 * user's own fetches or stashes legitimately move them while a gate runs.
 */
async function checkedGate(
  gate: Gate,
  worktree: string,
  log: (message: string) => void,
  signal?: AbortSignal,
): Promise<GateExecution> {
  const before = await gateGuardState(worktree)
  const run = await runGate(gate, worktree, log, signal)
  const after = await gateGuardState(worktree)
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
    return run
  }
  log(`gate '${gate.name}': changed project files or Git state`)
  return failedExecution(run, ...violations)
}

/** Describe a checkout change by gate name with a locale-independent status listing. */
async function checkoutViolation(gate: Gate, worktree: string): Promise<string> {
  const paths = await changedPathListing(worktree)
  return `gate '${gate.name}' changed project files or Git state; gates may write only ignored output.\nCheckout status after the gate:\n${paths.join("\n") || "(none listed; HEAD or the index changed)"}`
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
async function preparationState(worktree: string): Promise<PreparationState> {
  const [checkout, shared, guarded, hostScratch] = await Promise.all([
    checkoutSnapshot(worktree),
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

/**
 * Run one gate command, rendering byte-bounded evidence and fingerprinting a failure
 * from the line-bounded output before the byte bound applies.
 * @throws The abort reason when `signal` aborts, so a stop is never recorded as a gate failure.
 */
async function runGate(
  gate: Gate,
  worktree: string,
  log: (message: string) => void,
  signal?: AbortSignal,
): Promise<GateExecution> {
  log(`gate '${gate.name}': started in ${worktree}`)
  const started = Date.now()
  const result = await runShell(worktree, gate.command, signal, gate.timeoutMs)
  // runShell reports cancellation as exit 130; it must not consume retries or fail a task.
  signal?.throwIfAborted()
  const header = `gate '${gate.name}' (${gate.command}) -> exit ${result.code}`
  const tail = lastLines(result.output)
  const detail = byteBounded(tail)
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
}

/** The last {@link MAX_GATE_OUTPUT_LINES} lines of gate output. */
function lastLines(output: string): string {
  // Scan back for the newline before the retained lines instead of splitting all output.
  let start = output.length
  let lines = 0
  while (lines < MAX_GATE_OUTPUT_LINES && start > 0) {
    start = output.lastIndexOf("\n", start - 1)
    lines += 1
  }
  if (lines === MAX_GATE_OUTPUT_LINES && start >= 0) {
    return output.slice(start + 1)
  }
  return output
}

/**
 * At most {@link MAX_GATE_OUTPUT_BYTES} trailing UTF-8 bytes of `detail`, cut on a
 * scalar boundary and prefixed with the number of omitted bytes.
 */
function byteBounded(detail: string): string {
  const total = Buffer.byteLength(detail)
  if (total <= MAX_GATE_OUTPUT_BYTES) {
    return detail
  }
  // Every UTF-16 code unit encodes to at least one UTF-8 byte, so the byte suffix fits in
  // MAX_GATE_OUTPUT_BYTES + 1 trailing units; the extra unit covers a surrogate pair split
  // at the slice start, whose three-byte replacement character the cut below always skips.
  const bytes = Buffer.from(detail.slice(-(MAX_GATE_OUTPUT_BYTES + 1)))
  let cut = Math.max(0, bytes.byteLength - MAX_GATE_OUTPUT_BYTES)
  // Advance past continuation bytes so the retained suffix starts on a scalar boundary.
  while (cut < bytes.byteLength && isUtf8Continuation(bytes[cut])) {
    cut += 1
  }
  const kept = bytes.subarray(cut)
  return `[${total - kept.byteLength} earlier bytes omitted]\n${kept.toString("utf8")}`
}

/** An unchanged failure after a corrective pass needs intervention, not another identical retry. */
function gateBlocker(results: GateResult[], previous?: string): string | undefined {
  const failure = results.find((result) => !result.passed)
  if (failure?.timedOut) {
    return `Gate execution deadline reached; investigate the command or explicitly configure a longer timeout_ms before resuming.\n${failure.output}`
  }
  if (failure?.fingerprint && failure.fingerprint === previous) {
    return `Repeated identical gate failure after a corrective pass; stopping without bypassing the gate or spending another worker.\n${failure.output}`
  }
  return undefined
}

export type { GateProgress, GateResult, GateRunOptions }
export { gateBlocker, runGates }

import {
  checkoutSnapshot,
  realOrListedPath,
  type SharedGitState,
  sharedGitState,
  sharedGitStateChanges,
} from "./checkoutSnapshot.ts"
import { changedPathListing } from "./git.ts"
import { runShell } from "./runShell.ts"
import { findSequentially } from "./sequential.ts"
import type { Gate } from "./types.ts"
import { failureFingerprint, reusableProof, verifiedGate } from "./verification.ts"

const MAX_GATE_OUTPUT_LINES = 40
/** Byte bound on retained gate evidence, so one enormous line cannot flood prompts or checkpoints. */
const MAX_GATE_OUTPUT_BYTES = 65_536
/** Every UTF-16 code unit encodes to at most this many UTF-8 bytes. */
const MAX_UTF8_BYTES_PER_UNIT = 3
/** UTF-8 continuation bytes are exactly 0x80 through 0xBF. */
const UTF8_CONTINUATION_MIN = 0x80
const UTF8_CONTINUATION_END = 0xc0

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
  /**
   * Fail the first gate command that changes project files or checkout Git
   * state, naming it. Proof sweeps whose gates may write only ignored output
   * set this; witness runs whose architect actions legitimately create
   * project files (such as an initial lockfile) leave it unset.
   */
  rejectCheckoutChanges?: boolean
}

/** Execute ordered gates until the first failure; later gates cannot accept a failed checkout. */
export async function runGates(
  gates: Gate[],
  worktree: string,
  log: (message: string) => void,
  options: GateRunOptions = {},
): Promise<GateResult[]> {
  const { signal, onProgress, rejectCheckoutChanges = false } = options
  const results: GateResult[] = []
  const prepared = new Set<string>()
  // Gate commands can depend on earlier gate effects, so they run in order.
  await findSequentially(gates, async (gate, offset) => {
    signal?.throwIfAborted()
    onProgress?.({ index: offset + 1, total: gates.length, gate })
    const result = await preparedGate(gate, worktree, log, {
      prepared,
      signal,
      rejectCheckoutChanges,
    })
    if (result.reused) log(`gate '${gate.name}': reused host proof for identical declared inputs`)
    results.push(result)
    return result.passed ? undefined : result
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
  if (lookup.proof) return lookup.proof
  const preparationEvidence: string[] = []
  let preparationRan = false
  const setupFailure = await findSequentially(
    gate.setup ?? [],
    async (setup): Promise<GateResult | undefined> => {
      const key = JSON.stringify(setup)
      if (prepared.has(key)) return
      signal?.throwIfAborted()
      preparationRan = true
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
  )
  if (setupFailure) return setupFailure
  const result = await verifiedGate(
    gate,
    worktree,
    () =>
      rejectCheckoutChanges
        ? checkedGate(gate, worktree, log, signal)
        : executeGate(gate, worktree, log, signal),
    preparationRan || lookup.digest === undefined
      ? proof
      : { ...proof, precomputedDigest: lookup.digest },
  )
  return preparationEvidence.length
    ? { ...result, output: `${preparationEvidence.join("\n")}\n${result.output}` }
    : result
}

/** What a checked gate must leave untouched: its checkout and the shared Git control files. */
interface GateGuardState {
  checkout: string
  control: string
}

async function gateGuardState(worktree: string): Promise<GateGuardState> {
  const [checkout, shared] = await Promise.all([
    checkoutSnapshot(worktree),
    sharedGitState(worktree),
  ])
  return { checkout, control: shared.control }
}

/**
 * Execute one gate command and fail it when it changed project files, checkout
 * Git state, or the repository config, hooks or info that every linked worktree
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
): Promise<GateResult> {
  const before = await gateGuardState(worktree)
  const result = await executeGate(gate, worktree, log, signal)
  const after = await gateGuardState(worktree)
  const violations = [
    ...(after.checkout === before.checkout ? [] : [await checkoutViolation(gate, worktree)]),
    ...(after.control === before.control
      ? []
      : [
          `gate '${gate.name}' changed the shared repository config, hooks or info; gates may write only ignored output.`,
        ]),
  ]
  if (!violations.length) return result
  const output = [result.output, ...violations].join("\n")
  log(`gate '${gate.name}': changed project files or Git state`)
  return { ...result, passed: false, output, fingerprint: failureFingerprint(output) }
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
}

/**
 * Everything setup must leave untouched: the checkout itself and the refs,
 * config, hooks and info a linked worktree shares with its source repository.
 */
async function preparationState(worktree: string): Promise<PreparationState> {
  const [checkout, shared, guarded] = await Promise.all([
    checkoutSnapshot(worktree),
    sharedGitState(worktree),
    realOrListedPath(worktree),
  ])
  return { checkout, shared, guarded }
}

/** Name what a setup command changed, or nothing when it stayed within ignored output. */
function preparationViolation(
  before: PreparationState,
  after: PreparationState,
): string | undefined {
  const violations = [
    ...(before.checkout === after.checkout ? [] : ["project files or checkout Git state"]),
    ...sharedGitStateChanges(before.shared, after.shared, before.guarded).map(
      (change) => `shared Git ${change}`,
    ),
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
  const detail = boundedDetail(result.output)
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

/**
 * Keep the last {@link MAX_GATE_OUTPUT_LINES} lines of gate output, then at most
 * {@link MAX_GATE_OUTPUT_BYTES} UTF-8 bytes of them, cut on a scalar boundary and
 * prefixed with the number of omitted bytes.
 */
function boundedDetail(output: string): string {
  // Scan back for the newline before the retained lines instead of splitting all output.
  let start = output.length
  let lines = 0
  while (lines < MAX_GATE_OUTPUT_LINES && start > 0) {
    start = output.lastIndexOf("\n", start - 1)
    lines += 1
  }
  const detail = lines === MAX_GATE_OUTPUT_LINES && start >= 0 ? output.slice(start + 1) : output
  const total = Buffer.byteLength(detail)
  if (total <= MAX_GATE_OUTPUT_BYTES) return detail
  // The byte suffix lies within this many trailing code units, so the whole text is never copied.
  const bytes = Buffer.from(detail.slice(-MAX_GATE_OUTPUT_BYTES * MAX_UTF8_BYTES_PER_UNIT))
  let cut = Math.max(0, bytes.byteLength - MAX_GATE_OUTPUT_BYTES)
  // Advance past continuation bytes so the retained suffix starts on a scalar boundary.
  while (
    cut < bytes.byteLength &&
    (bytes[cut] ?? 0) >= UTF8_CONTINUATION_MIN &&
    (bytes[cut] ?? 0) < UTF8_CONTINUATION_END
  ) {
    cut += 1
  }
  const kept = bytes.subarray(cut)
  return `[${total - kept.byteLength} earlier bytes omitted]\n${kept.toString("utf8")}`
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

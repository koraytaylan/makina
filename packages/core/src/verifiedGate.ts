/** Proof reuse for gate runs: cache lookups, pending-proof coordination and post-execution input checks. */
import { errorMessage } from "./errorMessage.ts"
import { failedExecution, failureFingerprint, type GateExecution } from "./gateFingerprint.ts"
import type { GateResult, GateWaitDeadline } from "./gateResult.ts"
import { reportGateWait } from "./gateSlots.ts"
import { journalEvent } from "./journal.ts"
import {
  acceptableKeys,
  cachedProof,
  proofKey,
  proofPrefix,
  reusedProof,
  storeProof,
} from "./proofCache.ts"
import {
  type AfterCommandInputs,
  type CheckoutProofRead,
  checkoutProofRead,
  declaredInputs,
  type ProofRead,
  proofDigest,
  proofRead,
  type sweepInputReader,
} from "./proofDigest.ts"
import type { FileObserver } from "./snapshotMeasurements.ts"
import { proofPrograms } from "./toolchainCommands.ts"
import type { Gate } from "./types.ts"
import {
  proofDeadlines,
  settledProof,
  verificationRegistry,
  waitForProof,
} from "./verificationRegistry.ts"

/**
 * Proof cache options. `checked` marks a proof sweep that rejects any change to
 * project files or checkout Git state: a checked proof also satisfies an unchecked
 * request, but an unchecked proof can never satisfy a checked one.
 */
interface ProofOptions {
  signal?: AbortSignal
  checked?: boolean
  precomputedSnapshot?: string
}

/**
 * Options for {@link verifiedGate}. `precomputedDigest` is the input digest a
 * caller computed with {@link reusableProof} when nothing has executed in the
 * checkout since, and `precomputedSnapshot` the sweep's unchanged checkout baseline; they
 * replace only the first cache lookup and the snapshot that execution is first given,
 * while every later lookup and the post-execution change check read the checkout again.
 */
interface VerifiedGateOptions extends ProofOptions {
  /** Execute independently of cached and pending proofs, keeping all input checks. */
  bypassCache?: boolean
  onDigest?: (digest: string) => void
  onProofWait?: (until: GateWaitDeadline) => Promise<void> | void
  deadline?: GateWaitDeadline
  precomputedDigest?: string
  afterInputs?: AfterCommandInputs
  onAfterSnapshot?: (snapshot: string) => void
}

/**
 * What a gate's execution is given of its checkout: the snapshot (checkoutSnapshot.ts) of
 * the sweep's initial read when no intervening command went unchecked, and a reader
 * that keys the checkout exactly as this proof does.
 */
interface ProofCheckout {
  readonly before?: string
  readonly read: (onFile?: FileObserver) => Promise<CheckoutProofRead>
  readonly onAfterFile?: FileObserver
}

/**
 * A gate's execution, with the read of its checkout that {@link ProofCheckout.read} took
 * after its command ended, if it took one: the post-execution change check of a gate
 * without declared inputs then keys that read rather than reading the checkout again.
 */
interface VerifiedExecution extends GateExecution {
  readonly after?: CheckoutProofRead
}

/** Why a proof cannot accept a checkout whose declared inputs changed while its gate ran. */
const INPUTS_CHANGED_MESSAGE =
  "Declared verification inputs changed during execution; this proof cannot accept the checkout."

/** A {@link reusableProof} lookup: the reusable proof, if any, and the digest it was keyed by. */
interface ProofLookup {
  proof?: GateResult
  /** Absent when the inputs could not be keyed yet. */
  digest?: string
  /** The checkout snapshot, when measured or supplied. */
  snapshot?: string
}

/**
 * Look up a cached successful proof for the checkout's current inputs (declared, or
 * else the checkout's complete content) without executing anything, so callers can
 * skip preparation that a reused proof never needs. Inputs that cannot be keyed yet
 * are misses; the normal verified path then reports any input error after preparation. A checked
 * request accepts only a proof that was itself checked. The computed digest is
 * returned too, so a caller that executes nothing before {@link verifiedGate} can
 * pass it on instead of reading and hashing the whole input closure again.
 * @throws When `signal` aborts.
 */
async function reusableProof(
  gate: Gate,
  directory: string,
  options: ProofOptions & { readInputs?: ReturnType<typeof sweepInputReader>["read"] } = {},
): Promise<ProofLookup> {
  const { signal, checked = false, precomputedSnapshot } = options
  signal?.throwIfAborted()
  if (!proofPrograms([gate]).complete) {
    return {}
  }
  let read: ProofRead
  try {
    if (options.readInputs) {
      read = await options.readInputs(gate, precomputedSnapshot)
    } else {
      read = await proofRead(gate, directory, signal, { snapshot: precomputedSnapshot })
    }
  } catch {
    signal?.throwIfAborted()
    return {}
  }
  if (read.bypass) {
    return {}
  }
  const { digest, snapshot } = read
  const cached = await cachedProof(acceptableKeys(digest, checked, proofPrefix(gate, directory)))
  signal?.throwIfAborted()
  if (cached) {
    return { proof: reusedProof(cached), digest, snapshot }
  }
  return { digest, snapshot }
}

/**
 * Reuse successful proofs only for a complete input closure (the declared inputs, or
 * else the checkout's complete content, whose change during execution merely skips
 * caching), never failed or interrupted runs, and never an unchecked proof for a
 * checked request. Callers wait
 * for another caller's pending proof of the same inputs rather than racing it in the
 * same checkout, adopting a failure only from a proof in their own checking mode.
 * A proof in the other mode is only waited on until it settles: a checked caller then
 * proves the gate itself, because an unchecked proof never observed checkout changes,
 * and an unchecked caller reuses a cached checked pass or otherwise proves the gate
 * itself, because a checked failure may be a checkout change it tolerates.
 * Each retry after waiting recomputes the digest, because the inputs may have
 * changed meanwhile. Declared inputs that cannot be keyed before execution fail the
 * proof without running it, so the caller receives a correctable gate failure; a
 * checkout that cannot be snapshotted runs the gate without reuse.
 * @throws When `signal` aborts.
 */
async function verifiedGate(
  gate: Gate,
  directory: string,
  execute: (checkout: ProofCheckout) => Promise<VerifiedExecution>,
  options: VerifiedGateOptions = {},
): Promise<GateResult> {
  const { precomputedDigest, precomputedSnapshot, onAfterSnapshot, afterInputs, ...proof } = options
  const { signal, checked = false } = proof
  signal?.throwIfAborted()
  const read = (onFile?: FileObserver) => checkoutProofRead(gate, directory, signal, onFile)
  let keyed: ProofRead
  try {
    keyed = await proofReadOnce(gate, directory, signal, { precomputedDigest, precomputedSnapshot })
  } catch (error) {
    signal?.throwIfAborted()
    if (declaredInputs(gate)) {
      return unkeyableInputs(error)
    }
    // Undeclared inputs key on the checkout itself; one it cannot snapshot simply executes.
    reportBypass(directory, gate, "checkout could not be keyed")
    return (await execute({ read })).result
  }
  const { digest, snapshot: before } = keyed
  proof.onDigest?.(digest)
  signal?.throwIfAborted()
  const command = () => execute({ before, read, onAfterFile: afterInputs?.onFile })
  const observed = { digest, signal, onAfterSnapshot, afterInputs }
  const run = (cacheKey?: string) =>
    executeVerified(gate, directory, command, { ...observed, key: cacheKey })
  if (proof.bypassCache || keyed.bypass) {
    reportBypass(directory, gate, keyed.bypass ?? "fresh proof requested")
    return run()
  }
  const prefix = proofPrefix(gate, directory)
  const cached = await cachedProof(acceptableKeys(digest, checked, prefix))
  signal?.throwIfAborted()
  if (cached) {
    return reusedProof(cached)
  }
  const state = verificationRegistry()
  const key = proofKey(digest, checked, prefix)
  // Callers wait for existing work, but never cancel another caller's proof.
  const pending = state.pending.get(key)
  if (pending) {
    const failed = await adoptedFailure(key, pending, proof)
    return failed ?? verifiedGate(gate, directory, execute, proof)
  }
  // Another mode's failure is judged by different rules, so it is never adopted; only
  // its success is reused, through the cache, when the mode is acceptable.
  const otherMode = state.pending.get(proofKey(digest, !checked, prefix))
  if (otherMode) {
    reportGateWait(proof.onProofWait, proofDeadlines().get(otherMode))
    await settledProof(otherMode, signal)
    return verifiedGate(gate, directory, execute, proof)
  }
  // Nothing waited since the digest's read, so execution may take its snapshot as the checkout before it.
  return publishProof(key, run(key), proof.deadline)
}

async function publishProof(
  key: string,
  running: Promise<GateResult>,
  deadline?: GateWaitDeadline,
) {
  const state = verificationRegistry()
  proofDeadlines().set(running, deadline ?? (() => 0))
  state.pending.set(key, running)
  try {
    return await running
  } finally {
    // A waiter may already have replaced an abandoned entry with its own proof.
    if (state.pending.get(key) === running) {
      state.pending.delete(key)
    }
  }
}

function reportBypass(directory: string, gate: Gate, reason: string): void {
  journalEvent("proof.bypass", { directory, gate: gate.name, reason })
}

/** Use the caller's digest when supplied, or read proof inputs with any known checkout snapshot. */
async function proofReadOnce(
  gate: Gate,
  directory: string,
  signal: AbortSignal | undefined,
  { precomputedDigest, precomputedSnapshot }: VerifiedGateOptions,
): Promise<ProofRead> {
  if (precomputedDigest === undefined) {
    return await proofRead(gate, directory, signal, { snapshot: precomputedSnapshot })
  }
  return { digest: precomputedDigest, snapshot: precomputedSnapshot }
}

/**
 * Fail a proof whose declared inputs cannot be digested before execution (a symlink,
 * special file or unreadable path in the closure). Nothing executes, is cached or is
 * registered as pending, so the caller gets an ordinary correctable gate failure
 * instead of a rejection that would abort the whole task or integration sweep.
 */
function unkeyableInputs(error: unknown, prefix = ""): GateResult {
  const output = `${prefix}Declared verification inputs cannot be keyed: ${errorMessage(error)}; this proof cannot accept the checkout.`
  return { passed: false, violation: true, output, fingerprint: failureFingerprint(output) }
}

/**
 * Execute a gate and re-digest its declared inputs. A proof whose inputs changed, or
 * can no longer be digested (an input became a symlink or special file, or vanished),
 * fails with the gate's evidence kept and is never cached; its fingerprint derives
 * from the gate's identity basis, so a repeated identical failure keeps one identity
 * however its output was byte-bounded. Only a passing, unchanged proof with a cache key is cached.
 * @throws The abort reason when `signal` aborts, never a recorded failure.
 */
async function executeVerified(
  gate: Gate,
  directory: string,
  execute: () => Promise<VerifiedExecution>,
  options: {
    digest: string
    key?: string
    signal?: AbortSignal
    onAfterSnapshot?: (snapshot: string) => void
    afterInputs?: AfterCommandInputs
  },
): Promise<GateResult> {
  const { digest, key, signal, onAfterSnapshot } = options
  const execution = await execute()
  if (execution.after !== undefined) {
    onAfterSnapshot?.(execution.after.snapshot)
  }
  signal?.throwIfAborted()
  let change: string | undefined
  try {
    if ((await digestAfter(gate, directory, execution, options)) !== digest) {
      change = INPUTS_CHANGED_MESSAGE
    }
  } catch (error) {
    change = `Declared verification inputs changed during execution: ${errorMessage(error)}; this proof cannot accept the checkout.`
  }
  signal?.throwIfAborted()
  if (change !== undefined) {
    if (declaredInputs(gate)) {
      return failedExecution(execution, change).result
    }
    // A checkout-keyed proof judges the checkout as it was; it is only never reused.
    return execution.result
  }
  if (key !== undefined && execution.result.passed) {
    await storeProof(key, execution.result)
  }
  return execution.result
}

/**
 * The proof digest of a checkout after its gate ran: the read the execution took after its
 * command ended when the gate keys on its checkout, else a fresh digest.
 */
function digestAfter(
  gate: Gate,
  directory: string,
  execution: VerifiedExecution,
  { signal, afterInputs }: VerifiedGateOptions,
): Promise<string> {
  if (afterInputs && execution.after !== undefined) {
    return afterInputs.read(execution.after.snapshot)
  }
  if (!declaredInputs(gate) && execution.after !== undefined) {
    return Promise.resolve(execution.after.digest)
  }
  return proofDigest(gate, directory, signal, execution.after?.snapshot)
}

/**
 * Wait for another caller's acceptable proof. Returns its failure, which fails closed
 * and is never cached, or nothing when the caller should look again: the proof passed
 * and is now cached, or its owner was cancelled or failed to run, in which case this
 * caller proves the gate afresh under its own signal.
 * @throws When this caller's own `signal` aborts.
 */
async function adoptedFailure(
  key: string,
  pending: Promise<GateResult>,
  { signal, onProofWait }: VerifiedGateOptions,
): Promise<GateResult | undefined> {
  reportGateWait(onProofWait, proofDeadlines().get(pending))
  const state = verificationRegistry()
  let result: GateResult
  try {
    result = await waitForProof(pending, signal)
  } catch (error) {
    // Only this caller's own cancellation may end its proof.
    if (signal?.aborted) {
      throw error
    }
    if (state.pending.get(key) === pending) {
      state.pending.delete(key)
    }
    return undefined
  }
  signal?.throwIfAborted()
  if (result.passed) {
    return undefined
  }
  return result
}

export type { ProofCheckout, VerifiedExecution, VerifiedGateOptions }
export { reusableProof, unkeyableInputs, verifiedGate }

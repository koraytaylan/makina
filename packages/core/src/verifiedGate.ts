/** Proof reuse for gate runs: cache lookups, pending-proof coordination and post-execution input checks. */
import { errorMessage } from "./errorMessage.ts"
import { failedExecution, failureFingerprint, type GateExecution } from "./gateFingerprint.ts"
import type { GateResult } from "./gateResult.ts"
import { acceptableKeys, cachedProof, proofKey, reusedProof, storeProof } from "./proofCache.ts"
import { proofDigest } from "./proofDigest.ts"
import type { Gate } from "./types.ts"
import { verificationRegistry } from "./verificationRegistry.ts"

/**
 * Proof cache options. `checked` marks a proof sweep that rejects any change to
 * project files or checkout Git state: a checked proof also satisfies an unchecked
 * request, but an unchecked proof can never satisfy a checked one.
 */
interface ProofOptions {
  signal?: AbortSignal
  checked?: boolean
}

/**
 * Options for {@link verifiedGate}. `precomputedDigest` is the input digest a
 * caller computed with {@link reusableProof} when nothing has executed in the
 * checkout since; it replaces only the first cache lookup, while every later
 * lookup and the post-execution change check recompute the digest.
 */
interface VerifiedGateOptions extends ProofOptions {
  precomputedDigest?: string
}

/** Why a proof cannot accept a checkout whose declared inputs changed while its gate ran. */
const INPUTS_CHANGED_MESSAGE =
  "Declared verification inputs changed during execution; this proof cannot accept the checkout."

/** A {@link reusableProof} lookup: the reusable proof, if any, and the digest it was keyed by. */
interface ProofLookup {
  proof?: GateResult
  /** Absent when the gate declares no inputs or its inputs could not be keyed yet. */
  digest?: string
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
  options: ProofOptions = {},
): Promise<ProofLookup> {
  const { signal, checked = false } = options
  signal?.throwIfAborted()
  let digest: string
  try {
    digest = await proofDigest(gate, directory, signal)
  } catch {
    signal?.throwIfAborted()
    return {}
  }
  const cached = await cachedProof(acceptableKeys(digest, checked))
  if (cached) {
    return { proof: reusedProof(cached), digest }
  }
  return { digest }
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
  execute: () => Promise<GateExecution>,
  options: VerifiedGateOptions = {},
): Promise<GateResult> {
  const { precomputedDigest, ...proof } = options
  const { signal, checked = false } = proof
  signal?.throwIfAborted()
  let digest: string
  try {
    digest = precomputedDigest ?? (await proofDigest(gate, directory, signal))
  } catch (error) {
    if (signal?.aborted) {
      throw error
    }
    if (gate.inputs) {
      return unkeyableInputs(error)
    }
    // Undeclared inputs key on the checkout itself; one it cannot snapshot simply executes.
    return (await execute()).result
  }
  signal?.throwIfAborted()
  const cached = await cachedProof(acceptableKeys(digest, checked))
  if (cached) {
    return reusedProof(cached)
  }
  const state = verificationRegistry()
  const key = proofKey(digest, checked)
  // Callers wait for existing work, but never cancel another caller's proof.
  const pending = state.pending.get(key)
  if (pending) {
    return (
      (await adoptedFailure(key, pending, signal)) ?? verifiedGate(gate, directory, execute, proof)
    )
  }
  // Another mode's failure is judged by different rules, so it is never adopted; only
  // its success is reused, through the cache, when the mode is acceptable.
  const otherMode = state.pending.get(proofKey(digest, !checked))
  if (otherMode) {
    await settledProof(otherMode, signal)
    return verifiedGate(gate, directory, execute, proof)
  }
  const running = executeVerified(gate, directory, execute, { digest, key, signal })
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

/**
 * Fail a proof whose declared inputs cannot be digested before execution (a symlink,
 * special file or unreadable path in the closure). Nothing executes, is cached or is
 * registered as pending, so the caller gets an ordinary correctable gate failure
 * instead of a rejection that would abort the whole task or integration sweep.
 */
function unkeyableInputs(error: unknown): GateResult {
  const output = `Declared verification inputs cannot be keyed: ${errorMessage(error)}; this proof cannot accept the checkout.`
  return { passed: false, violation: true, output, fingerprint: failureFingerprint(output) }
}

/**
 * Execute a gate and re-digest its declared inputs. A proof whose inputs changed, or
 * can no longer be digested (an input became a symlink or special file, or vanished),
 * fails with the gate's evidence kept and is never cached; its fingerprint derives
 * from the gate's identity basis, so a repeated identical failure keeps one identity
 * however its output was byte-bounded. Only a passing, unchanged proof is cached.
 * @throws The abort reason when `signal` aborts, never a recorded failure.
 */
async function executeVerified(
  gate: Gate,
  directory: string,
  execute: () => Promise<GateExecution>,
  options: { digest: string; key: string; signal?: AbortSignal },
): Promise<GateResult> {
  const { digest, key, signal } = options
  const execution = await execute()
  signal?.throwIfAborted()
  let change: string | undefined
  try {
    if ((await proofDigest(gate, directory, signal)) !== digest) {
      change = INPUTS_CHANGED_MESSAGE
    }
  } catch (error) {
    if (signal?.aborted) {
      throw error
    }
    change = `Declared verification inputs changed during execution: ${errorMessage(error)}; this proof cannot accept the checkout.`
  }
  if (change !== undefined) {
    if (gate.inputs) {
      return failedExecution(execution, change).result
    }
    // A checkout-keyed proof judges the checkout as it was; it is only never reused.
    return execution.result
  }
  if (execution.result.passed) {
    await storeProof(key, execution.result)
  }
  return execution.result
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
  signal?: AbortSignal,
): Promise<GateResult | undefined> {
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

/**
 * Wait until another caller's proof settles, whatever its outcome, without adopting it.
 * @throws When this caller's own `signal` aborts.
 */
async function settledProof(pending: Promise<GateResult>, signal?: AbortSignal): Promise<void> {
  try {
    await waitForProof(pending, signal)
  } catch (error) {
    if (signal?.aborted) {
      throw error
    }
  }
}

async function waitForProof(
  pending: Promise<GateResult>,
  signal?: AbortSignal,
): Promise<GateResult> {
  if (!signal) {
    return pending
  }
  signal.throwIfAborted()
  let cancel: () => void = () => undefined
  const aborted = new Promise<never>((_resolve, reject) => {
    cancel = () => reject(signal.reason)
    signal.addEventListener("abort", cancel, { once: true })
  })
  try {
    return await Promise.race([pending, aborted])
  } finally {
    signal.removeEventListener("abort", cancel)
  }
}

export { reusableProof, verifiedGate }

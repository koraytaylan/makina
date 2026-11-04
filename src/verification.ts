import { createHash } from "node:crypto"
import type { Stats } from "node:fs"
import { lstat, mkdir, readdir, readFile, realpath, rm, stat } from "node:fs/promises"
import { join, resolve, sep } from "node:path"
import { frameRepository } from "./checkoutSnapshot.ts"
import { compareCodeUnits } from "./compare.ts"
import { appendDiagnostic } from "./diagnostics.ts"
import { errorMessage } from "./errorMessage.ts"
import {
  PRIVATE_DIRECTORY_MODE,
  PRIVATE_FILE_MODE,
  unlessMissing,
  writeFileAtomic,
} from "./fsPath.ts"
import type { GateResult } from "./gateResult.ts"
import { type HostEnvironment, hostEnvironment } from "./hostEnvironment.ts"
import { reloadSafeRegistry } from "./hostRegistry.ts"
import { parseJsonText } from "./jsonSpans.ts"
import { MAKINA_PERMISSIONS, VERIFY_ALL_ARGUMENT } from "./permissions.ts"
import { isPlainRecord } from "./record.ts"
import { CHECKOUT_ONLY_RULE } from "./roleCheckoutOnly.ts"
import { findSequentially, forEachSequentially } from "./sequential.ts"
import { sha256Hex } from "./sha256.ts"
import { hashRegularFile, RegularFileMismatchError } from "./snapshotEntries.ts"
import { makinaStateHome } from "./stateHome.ts"
import type { Gate, PermissionRule } from "./types.ts"

interface VerificationPolicy {
  directory: string
  gates: Gate[]
  allowShell: boolean
}

interface VerificationRegistry {
  sessions: Map<string, VerificationPolicy>
  cache: Map<string, GateResult>
  pending: Map<string, Promise<GateResult>>
}

/** Bound on cached successful proofs; the least recently used proof is evicted first. */
const MAX_CACHED_PROOFS = 256

/** Bound on successful proofs kept in the state home; the oldest written proof is removed first. */
const MAX_PERSISTED_PROOFS = 1024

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

/**
 * One gate execution: its published evidence plus `basis`, the host-internal text its
 * failure identity derives from: the gate header and the line-bounded but not
 * byte-bounded output tail (plus any violation the gate layer appended). A failure
 * fingerprint therefore never depends on where a byte cut fell or how many bytes it
 * omitted, both of which shift with the width of normalized timing text, and a
 * failure this layer adds is fingerprinted like the gate's own. `basis` is never
 * published or cached; only `result` is.
 */
interface GateExecution {
  result: GateResult
  basis: string
}

/**
 * Fail `execution` with `violations` appended to its output, fingerprinting the
 * failure from the extended basis exactly like the gate's own.
 */
function failedExecution({ result, basis }: GateExecution, ...violations: string[]): GateExecution {
  const nextBasis = [basis, ...violations].join("\n")
  return {
    result: {
      ...result,
      passed: false,
      violation: true,
      output: [result.output, ...violations].join("\n"),
      fingerprint: failureFingerprint(nextBasis),
    },
    basis: nextBasis,
  }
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

/** The cache key for one input digest under one checking mode. */
function proofKey(digest: string, checked: boolean): string {
  let choice: "checked" | "unchecked"
  if (checked) {
    choice = "checked"
  } else {
    choice = "unchecked"
  }
  return `${choice}:${digest}`
}

/** Cached proofs acceptable to a request, strongest first. */
function acceptableKeys(digest: string, checked: boolean): string[] {
  if (checked) {
    return [proofKey(digest, true)]
  }
  return [proofKey(digest, true), proofKey(digest, false)]
}

function registry(): VerificationRegistry {
  return reloadSafeRegistry<VerificationRegistry>("verification", () => ({
    sessions: new Map(),
    cache: new Map(),
    pending: new Map(),
  }))
}

/**
 * Bind a role to exactly the host-selected check catalog; the host, not the
 * gate's scope, decides which gates a role may request. `allowShell` is the
 * explicit host-authorized architect exemption from the raw-shell restriction.
 */
function bindVerification(
  sessionId: string,
  directory: string,
  gates: Gate[],
  allowShell = false,
): void {
  registry().sessions.set(sessionId, {
    directory,
    allowShell,
    gates: gates.map((gate) => structuredClone(gate)),
  })
}

/** Remove authority only after the child has stopped. */
function clearVerification(sessionId: string): void {
  registry().sessions.delete(sessionId)
}

/** Whether a session has host-bound verification authority; a test seam for binding cleanup. */
function verificationBound(sessionId: string): boolean {
  return registry().sessions.has(sessionId)
}

/** Architects are exempt from the worker shell restriction. */
function verificationShellRestricted(sessionId: string): boolean {
  const policy = registry().sessions.get(sessionId)
  return policy !== undefined && !policy.allowShell
}

/** Architects have no plugin-imposed tool restrictions; host acceptance remains independent. */
function architectVerificationRules(): PermissionRule[] {
  return [{ action: "*", resource: "*", effect: "allow" }]
}

/**
 * Side effects a read-only architect (integration or final reviewer, task
 * consultation, repair review) must never take: edits, delegation, nested
 * lifecycle runs and factory settings changes. Each is a host-owned Git,
 * plan-record or lifecycle mutation that a read-only snapshot comparison of the
 * reviewed checkout cannot observe, so it is denied up front.
 */
const READ_ONLY_ARCHITECT_DENIED_ACTIONS: readonly string[] = [
  "edit",
  "subagent",
  MAKINA_PERMISSIONS.implement,
  MAKINA_PERMISSIONS.repair,
  MAKINA_PERMISSIONS.repairFeedback,
  MAKINA_PERMISSIONS.task,
  MAKINA_PERMISSIONS.plan,
  MAKINA_PERMISSIONS.config,
]

/**
 * Read-only architects keep the architect's verification authority (bounded
 * shell diagnostics and any configured gate) while every side effect in
 * {@link READ_ONLY_ARCHITECT_DENIED_ACTIONS} is denied after the allow rule,
 * so read-only scope is enforced rather than only detected afterwards, and
 * nothing outside the reviewed checkout is reached (CHECKOUT_ONLY_RULE).
 */
function readOnlyArchitectRules(): PermissionRule[] {
  return [
    ...architectVerificationRules(),
    ...READ_ONLY_ARCHITECT_DENIED_ACTIONS.map(
      (action): PermissionRule => ({ action, resource: "*", effect: "deny" }),
    ),
    CHECKOUT_ONLY_RULE,
  ]
}

/** Why a session no factory role is bound to cannot verify. */
const UNBOUND_VERIFICATION_ERROR = "verification is available only to active factory roles"

/** The `makina_verify` refusal for a check name that is not a string. */
const NON_STRING_CHECK_NAME_ERROR = "name must be a string"

/** The `makina_verify` refusal for an `all` flag that is not a boolean. */
const NON_BOOLEAN_ALL_ERROR = `${VERIFY_ALL_ARGUMENT} must be a boolean`

/** The `makina_verify` refusal for a request naming one check and all checks at once. */
const CHECK_SELECTION_ERROR = "request either one check by name or all checks, not both"

/** Why a role cannot run the named gate. */
function unapprovedGateError(name: string): string {
  return `gate '${name}' is not an approved check for this role`
}

/** Resolve the bound catalog, or the one named gate in it. */
function roleVerification(sessionId: string, name?: string): VerificationPolicy {
  const policy = registry().sessions.get(sessionId)
  if (!policy) {
    throw new Error(UNBOUND_VERIFICATION_ERROR)
  }
  if (name === undefined) {
    return policy
  }
  const gate = policy.gates.find((candidate) => candidate.name === name)
  if (!gate) {
    throw new Error(unapprovedGateError(name))
  }
  return { ...policy, gates: [gate] }
}

/** The ESC control character that introduces ANSI terminal sequences. */
const ESCAPE_CODE_POINT = 0x1b
/** ANSI control sequences (colors, cursor movement) that terminals render invisibly. */
const ANSI_ESCAPE_PATTERN = new RegExp(
  `${String.fromCodePoint(ESCAPE_CODE_POINT)}\\[[0-9;?]*[ -/]*[@-~]`,
  "gu",
)
/** ISO-8601 date-times such as `2026-10-20T12:34:56.789Z` or `2026-10-20 12:34`. */
const ISO_TIMESTAMP_PATTERN =
  /\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:[.,]\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?/gu
/** Wall-clock times such as `12:34:56.789`, excluding `file:line:column` locations. */
const CLOCK_TIME_PATTERN = /(?<![\d:])\d{1,2}:\d{2}:\d{2}(?:[.,]\d+)?(?![\d:])/gu
/** Elapsed durations such as bun's `[12.34ms]`, `1.23s` or `(450 ms)`. */
const DURATION_PATTERN = /\b\d+(?:\.\d+)? ?(?:ns|µs|μs|us|ms|min|s|m)\b/gu

/**
 * Identify a failure independently of elapsed-time diagnostics: the hash covers the
 * output with ANSI escapes removed and only timestamps and durations replaced, so an
 * unchanged failure repeats its fingerprint while different assertions stay distinct.
 */
function failureFingerprint(output: string): string {
  const normalized = output
    .replace(ANSI_ESCAPE_PATTERN, "")
    .replace(ISO_TIMESTAMP_PATTERN, "<timestamp>")
    .replace(CLOCK_TIME_PATTERN, "<time>")
    .replace(DURATION_PATTERN, "<duration>")
  return sha256Hex(normalized)
}

/** Mark a cached proof as reused so evidence never presents it as a fresh execution. */
function reusedProof(cached: GateResult): GateResult {
  return {
    ...cached,
    reused: true,
    output: `${cached.output}\nReused host proof for identical inputs.`,
  }
}

/**
 * The first cached proof among `keys`, in order. A hit becomes the most recently
 * used entry, so proofs reused on every sweep outlive proofs that were never read.
 */
async function cachedProof(keys: string[]): Promise<GateResult | undefined> {
  const { cache } = registry()
  // Keys are ordered strongest first, so the first hit wins.
  const hit = await findSequentially(keys, async (key) => {
    const cached = cache.get(key) ?? (await persistedProof(key))
    if (!cached) {
      return
    }
    return { key, cached }
  })
  if (!hit) {
    return undefined
  }
  cache.delete(hit.key)
  cache.set(hit.key, hit.cached)
  return hit.cached
}

/** Where successful proofs outlive the process, so a plugin reload or restart reuses them. */
function persistedProofDirectory(): string {
  return join(makinaStateHome(), "proofs")
}

function persistedProofPath(key: string): string {
  return join(persistedProofDirectory(), `${sha256Hex(key)}.json`)
}

/**
 * A persisted successful proof for `key`, or nothing when none is stored. A
 * record that is not a passing proof for exactly this key is discarded rather
 * than trusted, and a store that cannot be read is a recorded cache miss.
 */
async function persistedProof(key: string): Promise<GateResult | undefined> {
  const path = persistedProofPath(key)
  let text: string | undefined
  try {
    text = await unlessMissing(readFile(path, "utf8"))
  } catch (error) {
    // An unreadable store is a cache miss: the gate simply executes again.
    appendDiagnostic(`persisted proof unreadable: ${errorMessage(error)}`)
    return undefined
  }
  if (text === undefined) {
    return undefined
  }
  const record = parseJsonText(text)
  if (
    isPlainRecord(record) &&
    record.key === key &&
    isPlainRecord(record.result) &&
    record.result.passed === true &&
    typeof record.result.output === "string"
  ) {
    return { passed: true, output: record.result.output }
  }
  await rm(path, { force: true }).catch((error: unknown) =>
    appendDiagnostic(`discarding a malformed persisted proof failed: ${errorMessage(error)}`),
  )
  return undefined
}

/** Persist one successful proof, then remove the oldest beyond {@link MAX_PERSISTED_PROOFS}. */
async function persistProof(key: string, result: GateResult): Promise<void> {
  const directory = persistedProofDirectory()
  await mkdir(directory, { recursive: true, mode: PRIVATE_DIRECTORY_MODE })
  const record = { key, result: { passed: true, output: result.output } }
  await writeFileAtomic(persistedProofPath(key), JSON.stringify(record), {
    mode: PRIVATE_FILE_MODE,
  })
  const names = (await readdir(directory)).filter((name) => name.endsWith(".json"))
  if (names.length <= MAX_PERSISTED_PROOFS) {
    return
  }
  const written = await Promise.all(
    names.map(async (name) => {
      const info = await unlessMissing(stat(join(directory, name)))
      return { name, time: info?.mtimeMs ?? 0 }
    }),
  )
  written.sort((left, right) => left.time - right.time)
  await Promise.all(
    written
      .slice(0, names.length - MAX_PERSISTED_PROOFS)
      .map(({ name }) => rm(join(directory, name), { force: true })),
  )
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
  const state = registry()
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
 * Cache a successful proof as the most recently used entry, evicting least recently
 * used proofs only while the bound would otherwise be exceeded; replacing an existing
 * key never evicts an unrelated proof. The proof is also persisted in the state home.
 */
async function storeProof(key: string, result: GateResult): Promise<void> {
  const { cache } = registry()
  cache.delete(key)
  while (cache.size >= MAX_CACHED_PROOFS) {
    const oldest = cache.keys().next().value
    if (oldest === undefined) {
      break
    }
    cache.delete(oldest)
  }
  cache.set(key, result)
  // Persistence only lets a later process reuse the proof; it never decides this one.
  await persistProof(key, result).catch((error: unknown) =>
    appendDiagnostic(`proof persistence failed: ${errorMessage(error)}`),
  )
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
  const state = registry()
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

/**
 * The proof key's input digest: the declared input closure when the gate names
 * one, otherwise the checkout's complete content (HEAD plus every staged,
 * unstaged and untracked byte; ignored build output excluded).
 */
function proofDigest(gate: Gate, directory: string, signal?: AbortSignal): Promise<string> {
  if (gate.inputs) {
    return inputDigest(gate, directory, signal)
  }
  return checkoutDigest(gate, directory)
}

/** Digest the gate, its directory, the host environment and the checkout's complete content. */
async function checkoutDigest(gate: Gate, directory: string): Promise<string> {
  const hash = createHash("sha256").update(
    JSON.stringify({ directory, gate, environment: sortedProcessEnvironment() }),
  )
  await frameRepository(hash, directory)
  return hash.digest("hex")
}

/** The host environment in code-unit order, independent of the host locale. */
function sortedProcessEnvironment(
  environment: HostEnvironment = hostEnvironment(),
): [string, string | undefined][] {
  return Object.entries(environment).sort(([left], [right]) => compareCodeUnits(left, right))
}

/**
 * Digest the gate, its directory, the host environment and every declared input's
 * path, mode and bytes; the checking mode is applied separately by {@link proofKey}.
 */
async function inputDigest(gate: Gate, directory: string, signal?: AbortSignal): Promise<string> {
  const matches = await inputPaths(gate.inputs ?? [], directory, signal)
  const closure = await inputClosure([...matches], directory, signal)
  const hash = createHash("sha256").update(
    JSON.stringify({ directory, gate, environment: sortedProcessEnvironment() }),
  )
  const ordered = [...closure].sort(([left], [right]) => compareCodeUnits(left, right))
  await forEachSequentially(ordered, async ([path, info]) => {
    signal?.throwIfAborted()
    hash.update(JSON.stringify([path, info.mode]))
    if (info.isFile()) {
      hash.update(await fileHash(resolve(directory, path), path, info, signal))
    }
  })
  signal?.throwIfAborted()
  return hash.digest("hex")
}

/**
 * Expand matched inputs into their complete closure: every matched directory
 * contributes all of its descendants, so editing, adding or deleting a file inside
 * a declared directory changes the proof key. Each entry is validated before any
 * descent, so nothing outside the checkout or behind a symlink is ever read.
 */
async function inputClosure(
  matches: string[],
  directory: string,
  signal?: AbortSignal,
): Promise<Map<string, Stats>> {
  const root = resolve(directory)
  const canonical = await realpath(directory)
  const closure = new Map<string, Stats>()
  const visit = async (path: string): Promise<void> => {
    signal?.throwIfAborted()
    if (closure.has(path)) {
      return
    }
    const info = await checkedInput(path, { root, canonical })
    closure.set(path, info)
    if (!info.isDirectory()) {
      return
    }
    const entries = (await readdir(resolve(root, path))).sort()
    await forEachSequentially(entries, (entry) => visit(join(path, entry)))
  }
  await forEachSequentially(matches, visit)
  return closure
}

/** Validate one input path as a regular file or directory reached without symlinks inside the checkout. */
async function checkedInput(
  path: string,
  checkout: { root: string; canonical: string },
): Promise<Stats> {
  const absolute = resolve(checkout.root, path)
  if (absolute !== checkout.root && !absolute.startsWith(`${checkout.root}${sep}`)) {
    throw new Error(`verification input '${path}' is outside the checkout`)
  }
  const info = await lstat(absolute)
  if (info.isSymbolicLink()) {
    // Symlink targets may be outside the declared closure; refuse unsafe reuse.
    throw new Error(
      `verification input '${path}' is a symlink; declare regular-file inputs instead`,
    )
  }
  if ((await realpath(absolute)) !== join(checkout.canonical, path)) {
    throw new Error(
      `verification input '${path}' traverses a symlink; declare regular-file inputs instead`,
    )
  }
  if (!(info.isFile() || info.isDirectory())) {
    throw new Error(`verification input '${path}' is not a regular file or directory`)
  }
  return info
}

async function inputPaths(
  patterns: string[],
  directory: string,
  signal?: AbortSignal,
): Promise<Set<string>> {
  const paths = new Set<string>()
  await forEachSequentially(patterns, async (pattern) => {
    signal?.throwIfAborted()
    for await (const path of new Bun.Glob(pattern).scan({
      cwd: directory,
      dot: true,
      onlyFiles: false,
    })) {
      signal?.throwIfAborted()
      paths.add(path)
    }
  })
  return paths
}

/**
 * Hash the bytes of the regular file `checked` describes at `absolute` without
 * following links or blocking on special files: the opened handle must still be that
 * same regular file, so an input swapped for a symlink, FIFO or other file after
 * validation fails closed. Errors name the `declared` checkout-relative input, like
 * every other input diagnostic, so fingerprints never embed the checkout location.
 * @throws When the file vanished, became a link or special file, or changed identity,
 * or when `signal` aborts.
 */
async function fileHash(
  absolute: string,
  declared: string,
  checked: Stats,
  signal?: AbortSignal,
): Promise<Buffer> {
  try {
    return (await hashRegularFile(absolute, { expected: checked, signal })).digest
  } catch (error) {
    if (!(error instanceof RegularFileMismatchError)) {
      throw error
    }
    throw new Error(`verification input '${declared}' changed while its proof key was computed`, {
      cause: error,
    })
  }
}

export type { GateExecution, VerificationPolicy }
export {
  architectVerificationRules,
  bindVerification,
  CHECK_SELECTION_ERROR,
  clearVerification,
  failedExecution,
  failureFingerprint,
  MAX_CACHED_PROOFS,
  MAX_PERSISTED_PROOFS,
  NON_BOOLEAN_ALL_ERROR,
  NON_STRING_CHECK_NAME_ERROR,
  persistedProofDirectory,
  READ_ONLY_ARCHITECT_DENIED_ACTIONS,
  readOnlyArchitectRules,
  reusableProof,
  roleVerification,
  UNBOUND_VERIFICATION_ERROR,
  unapprovedGateError,
  verificationBound,
  verificationShellRestricted,
  verifiedGate,
}

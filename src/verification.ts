import { createHash } from "node:crypto"
import { createReadStream, type Stats } from "node:fs"
import { lstat, readdir, realpath } from "node:fs/promises"
import { join, resolve, sep } from "node:path"
import process from "node:process"
import type { GateResult } from "./gates.ts"
import type { Gate } from "./types.ts"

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

const REGISTRY_KEY = Symbol.for("opencode-makina.verification")
const MAX_CACHED_PROOFS = 256

function registry(): VerificationRegistry {
  const host = globalThis as typeof globalThis & Record<symbol, VerificationRegistry | undefined>
  const value = host[REGISTRY_KEY] ?? { sessions: new Map(), cache: new Map(), pending: new Map() }
  host[REGISTRY_KEY] = value
  return value
}

/** Bind role checks to host-selected commands, with an explicit host-authorized architect exemption. */
export function bindVerification(
  sessionId: string,
  directory: string,
  gates: Gate[],
  allowShell = false,
): void {
  registry().sessions.set(sessionId, {
    directory,
    allowShell,
    gates: gates
      .filter((gate) => allowShell || gate.scope === "task")
      .map((gate) => structuredClone(gate)),
  })
}

/** Remove authority only after the child has stopped. */
export function clearVerification(sessionId: string): void {
  registry().sessions.delete(sessionId)
}

/** Whether a session has host-bound verification authority; a test seam for binding cleanup. */
export function verificationBound(sessionId: string): boolean {
  return registry().sessions.has(sessionId)
}

/** Architects are exempt from the worker shell restriction. */
export function verificationShellRestricted(sessionId: string): boolean {
  const policy = registry().sessions.get(sessionId)
  return policy !== undefined && !policy.allowShell
}

/** Architects have no plugin-imposed tool restrictions; host acceptance remains independent. */
export function architectVerificationRules(): Array<{
  action: string
  resource: string
  effect: string
}> {
  return [{ action: "*", resource: "*", effect: "allow" }]
}

/** Workers resolve task gates only; architects may resolve any configured gate. */
export function roleVerification(sessionId: string, name?: string): VerificationPolicy {
  const policy = registry().sessions.get(sessionId)
  if (!policy) throw new Error("verification is available only to active factory roles")
  if (name === undefined) return policy
  const gate = policy.gates.find((candidate) => candidate.name === name)
  if (!gate) throw new Error(`gate '${name}' is not an approved check for this role`)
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
export function failureFingerprint(output: string): string {
  const normalized = output
    .replace(ANSI_ESCAPE_PATTERN, "")
    .replace(ISO_TIMESTAMP_PATTERN, "<timestamp>")
    .replace(CLOCK_TIME_PATTERN, "<time>")
    .replace(DURATION_PATTERN, "<duration>")
  return createHash("sha256").update(normalized).digest("hex")
}

/** Mark a cached proof as reused so evidence never presents it as a fresh execution. */
function reusedProof(cached: GateResult): GateResult {
  return {
    ...cached,
    reused: true,
    output: `${cached.output}\nReused host proof for identical declared inputs.`,
  }
}

/**
 * Look up a cached successful proof for the checkout's current declared inputs without
 * executing anything, so callers can skip preparation that a reused proof never needs.
 * Gates without declared inputs, and inputs that cannot be keyed yet, are misses; the
 * normal verified path then reports any input error after preparation.
 * @throws When `signal` aborts.
 */
export async function reusableProof(
  gate: Gate,
  directory: string,
  signal?: AbortSignal,
): Promise<GateResult | undefined> {
  signal?.throwIfAborted()
  if (!gate.inputs) return undefined
  let key: string
  try {
    key = await inputKey(gate, directory, signal)
  } catch {
    signal?.throwIfAborted()
    return undefined
  }
  const cached = registry().cache.get(key)
  return cached ? reusedProof(cached) : undefined
}

/** Reuse successful proofs only for a declared complete input closure, never failed or interrupted runs. */
export async function verifiedGate(
  gate: Gate,
  directory: string,
  execute: () => Promise<GateResult>,
  signal?: AbortSignal,
): Promise<GateResult> {
  signal?.throwIfAborted()
  if (!gate.inputs) return execute()
  const key = await inputKey(gate, directory, signal)
  signal?.throwIfAborted()
  const state = registry()
  const cached = state.cache.get(key)
  if (cached) return reusedProof(cached)
  // Callers wait for existing work, but never cancel another caller's proof.
  const pending = state.pending.get(key)
  if (pending) {
    let result: GateResult
    try {
      result = await waitForProof(pending, signal)
    } catch (error) {
      // Only this caller's own cancellation may end its proof; when the owner was
      // cancelled or failed to run, prove the gate afresh under this caller's signal.
      if (signal?.aborted) throw error
      if (state.pending.get(key) === pending) state.pending.delete(key)
      return verifiedGate(gate, directory, execute, signal)
    }
    signal?.throwIfAborted()
    // A concurrent failure for the same checkout and inputs fails closed; it is never cached.
    if (!result.passed) return result
    return verifiedGate(gate, directory, execute, signal)
  }
  const running = executeVerified(gate, directory, execute, { key, signal })
  state.pending.set(key, running)
  try {
    return await running
  } finally {
    // A waiter may already have replaced an abandoned entry with its own proof.
    if (state.pending.get(key) === running) state.pending.delete(key)
  }
}

async function executeVerified(
  gate: Gate,
  directory: string,
  execute: () => Promise<GateResult>,
  options: { key: string; signal?: AbortSignal },
): Promise<GateResult> {
  const { key, signal } = options
  const result = await execute()
  signal?.throwIfAborted()
  if ((await inputKey(gate, directory, signal)) !== key) {
    const output = `${result.output}\nDeclared verification inputs changed during execution; this proof cannot accept the checkout.`
    return {
      ...result,
      passed: false,
      output,
      fingerprint: failureFingerprint(output),
    }
  }
  if (result.passed) storeProof(key, result)
  return result
}

function storeProof(key: string, result: GateResult): void {
  const { cache } = registry()
  if (cache.size >= MAX_CACHED_PROOFS) {
    const oldest = cache.keys().next().value
    if (oldest) cache.delete(oldest)
  }
  cache.set(key, result)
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

async function inputKey(gate: Gate, directory: string, signal?: AbortSignal): Promise<string> {
  const matches = await inputPaths(gate.inputs ?? [], directory, signal)
  const closure = await inputClosure([...matches], directory, signal)
  const environment = Object.entries(process.env).sort(([left], [right]) =>
    left.localeCompare(right),
  )
  const hash = createHash("sha256").update(JSON.stringify({ directory, gate, environment }))
  const ordered = [...closure].sort(
    ([left], [right]) => Number(left > right) - Number(left < right),
  )
  await ordered.reduce(async (previous, [path, info]) => {
    await previous
    signal?.throwIfAborted()
    hash.update(JSON.stringify([path, info.mode]))
    if (info.isFile()) hash.update(await fileHash(resolve(directory, path), signal))
  }, Promise.resolve())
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
    if (closure.has(path)) return
    const info = await checkedInput(path, { root, canonical })
    closure.set(path, info)
    if (!info.isDirectory()) return
    const entries = (await readdir(resolve(root, path))).sort()
    await entries.reduce(async (previous, entry) => {
      await previous
      await visit(join(path, entry))
    }, Promise.resolve())
  }
  await matches.reduce(async (previous, path) => {
    await previous
    await visit(path)
  }, Promise.resolve())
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
  if (!(info.isFile() || info.isDirectory()))
    throw new Error(`verification input '${path}' is not a regular file or directory`)
  return info
}

async function inputPaths(
  patterns: string[],
  directory: string,
  signal?: AbortSignal,
): Promise<Set<string>> {
  const paths = new Set<string>()
  await patterns.reduce(async (previous, pattern) => {
    await previous
    signal?.throwIfAborted()
    for await (const path of new Bun.Glob(pattern).scan({
      cwd: directory,
      dot: true,
      onlyFiles: false,
    })) {
      signal?.throwIfAborted()
      paths.add(path)
    }
  }, Promise.resolve())
  return paths
}

async function fileHash(path: string, signal?: AbortSignal): Promise<Buffer> {
  const hash = createHash("sha256")
  for await (const chunk of createReadStream(path, { signal })) hash.update(chunk)
  return hash.digest()
}

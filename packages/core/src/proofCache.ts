/** The successful-proof cache: checking-mode keys, the in-memory LRU and the state-home store. */
import { mkdir, readdir, readFile, rm, stat } from "node:fs/promises"
import { join } from "node:path"
import { appendDiagnostic } from "./diagnostics.ts"
import { errorMessage } from "./errorMessage.ts"
import {
  PRIVATE_DIRECTORY_MODE,
  PRIVATE_FILE_MODE,
  unlessMissing,
  writeFileAtomic,
} from "./fsPath.ts"
import { gateExecutionIdentity } from "./gateFingerprint.ts"
import type { GateResult } from "./gateResult.ts"
import { reloadSafeRegistry } from "./hostRegistry.ts"
import { parseJsonText } from "./jsonSpans.ts"
import { isPlainRecord } from "./record.ts"
import { recordRunWork } from "./runTiming.ts"
import { findSequentially, mapBounded } from "./sequential.ts"
import { DIGEST_PATTERN, sha256Hex } from "./sha256.ts"
import { makinaStateHome } from "./stateHome.ts"
import type { Gate } from "./types.ts"
import { verificationRegistry } from "./verificationRegistry.ts"

/** Bound on cached successful proofs; the least recently used proof is evicted first. */
const MAX_CACHED_PROOFS = 256

/** Bound on successful proofs kept in the state home; the oldest written proof is removed first. */
const MAX_PERSISTED_PROOFS = 1024

/** Target retained count after pruning, providing hysteresis to avoid O(N log N) prune on every write. */
const PERSISTED_PROOF_LOW_WATER = 768

/** Maximum concurrent `stat`/`rm` syscalls when pruning persisted proofs. */
const PROOF_STAT_CONCURRENCY = 32

/** Version 5 keys the gate's execution identity. Earlier versions serialized its declaration. */
function proofKey(digest: string, checked: boolean, prefix = ""): string {
  let choice: "checked" | "unchecked"
  if (checked) {
    choice = "checked"
  } else {
    choice = "unchecked"
  }
  return `${prefix}v5:${choice}:${digest}`
}

/** Index only role-requested evidence. A candidate still needs the complete current proof key. */
function proofPrefix(gate: Gate, directory: string): string {
  if (!gate.requestOnly) {
    return ""
  }
  return `${sha256Hex(JSON.stringify([directory, gateExecutionIdentity(gate)]))}.`
}

/** Index request-only proofs by their filenames so eviction and restarts need no separate state. */
async function recordedCandidates(gates: Gate[], directory: string): Promise<Gate[]> {
  if (gates.length === 0) {
    return []
  }
  let names: string[]
  try {
    names = await unlessMissing(readdir(persistedProofDirectory()), [])
  } catch (error) {
    appendDiagnostic(`proof listing unreadable: ${errorMessage(error)}`)
    return gates
  }
  const prefixes = new Set<string>()
  for (const name of [...names, ...verificationRegistry().cache.keys()]) {
    const [prefix] = name.split(".", 1)
    prefixes.add(`${prefix}.`)
  }
  return gates.filter((gate) => prefixes.has(proofPrefix(gate, directory)))
}

/** Cached proofs acceptable to a request, strongest first. */
function acceptableKeys(digest: string, checked: boolean, prefix = ""): string[] {
  if (checked) {
    return [proofKey(digest, true, prefix)]
  }
  return [proofKey(digest, true, prefix), proofKey(digest, false, prefix)]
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
 * Keep `result` in memory as the most recently used proof, evicting least recently used proofs only while the
 * bound would otherwise be exceeded; replacing an existing key never evicts an unrelated proof.
 */
function rememberProof(key: string, result: GateResult): void {
  const { cache } = verificationRegistry()
  cache.delete(key)
  while (cache.size >= MAX_CACHED_PROOFS) {
    const oldest = cache.keys().next().value
    if (oldest === undefined) {
      break
    }
    cache.delete(oldest)
  }
  cache.set(key, result)
}

/**
 * The first cached proof among `keys`, in order, read from memory or else from the state home. A hit becomes
 * the most recently used entry, so proofs reused on every sweep outlive proofs that were never read.
 */
async function cachedProof(keys: string[]): Promise<GateResult | undefined> {
  const { cache } = verificationRegistry()
  const started = performance.now()
  // Keys are ordered strongest first, so the first hit wins.
  const hit = await findSequentially(keys, async (key) => {
    const cached = cache.get(key) ?? (await persistedProof(key))
    if (!cached) {
      return
    }
    return { key, cached }
  })
  recordRunWork({ lookupMs: performance.now() - started })
  if (!hit) {
    return undefined
  }
  rememberProof(hit.key, hit.cached)
  return hit.cached
}

/** Where successful proofs outlive the process, so a plugin reload or restart reuses them. */
function persistedProofDirectory(): string {
  return join(makinaStateHome(), "proofs")
}

function persistedProofPath(key: string): string {
  const [group] = key.split(".", 1)
  let prefix = ""
  if (group && DIGEST_PATTERN.test(group)) {
    prefix = `${group}.`
  }
  return join(persistedProofDirectory(), `${prefix}${sha256Hex(key)}.json`)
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

const PROOF_PRUNING_REGISTRY_NAME = "proofCache.pruning"

function pruningDirectories(): Set<string> {
  return reloadSafeRegistry(PROOF_PRUNING_REGISTRY_NAME, () => new Set<string>())
}

/** Remove oldest persisted proofs down to {@link PERSISTED_PROOF_LOW_WATER}, coalescing concurrent prunes. */
async function prunePersistedProofs(directory: string): Promise<void> {
  const pruning = pruningDirectories()
  if (pruning.has(directory)) {
    return
  }
  pruning.add(directory)
  try {
    const names = (await readdir(directory)).filter((name) => name.endsWith(".json"))
    if (names.length <= MAX_PERSISTED_PROOFS) {
      return
    }
    const written = await mapBounded(names, PROOF_STAT_CONCURRENCY, async (name) => {
      const info = await unlessMissing(stat(join(directory, name)))
      return { name, time: info?.mtimeMs ?? 0 }
    })
    written.sort((left, right) => left.time - right.time)
    await mapBounded(
      written.slice(0, names.length - PERSISTED_PROOF_LOW_WATER),
      PROOF_STAT_CONCURRENCY,
      ({ name }) => rm(join(directory, name), { force: true }),
    )
  } finally {
    pruning.delete(directory)
  }
}

/** Persist one successful proof, then prune down to {@link PERSISTED_PROOF_LOW_WATER} once past {@link MAX_PERSISTED_PROOFS}. */
async function persistProof(key: string, result: GateResult): Promise<void> {
  const directory = persistedProofDirectory()
  await mkdir(directory, { recursive: true, mode: PRIVATE_DIRECTORY_MODE })
  const record = { key, result: { passed: true, output: result.output } }
  await writeFileAtomic(persistedProofPath(key), JSON.stringify(record), {
    mode: PRIVATE_FILE_MODE,
  })
  await prunePersistedProofs(directory)
}

/** Cache a successful proof as the most recently used entry and persist it in the state home. */
async function storeProof(key: string, result: GateResult): Promise<void> {
  rememberProof(key, result)
  // Persistence only lets a later process reuse the proof; it never decides this one.
  await persistProof(key, result).catch((error: unknown) =>
    appendDiagnostic(`proof persistence failed: ${errorMessage(error)}`),
  )
}

export {
  acceptableKeys,
  cachedProof,
  MAX_CACHED_PROOFS,
  MAX_PERSISTED_PROOFS,
  PERSISTED_PROOF_LOW_WATER,
  persistedProofDirectory,
  proofKey,
  proofPrefix,
  recordedCandidates,
  reusedProof,
  storeProof,
}

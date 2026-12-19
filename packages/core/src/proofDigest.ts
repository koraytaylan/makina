/** The proof key's input digest: a gate's declared input closure, or else the checkout's complete content. */
import { createHash } from "node:crypto"
import { checkoutSnapshot } from "./checkoutSnapshot.ts"
import { compareCodeUnits } from "./compare.ts"
import { buildDirectory, executionVariables } from "./execution.ts"
import { gateExecutionIdentity } from "./gateFingerprint.ts"
import { withoutGitOverrides } from "./gitProcess.ts"
import { type HostEnvironment, hostEnvironment } from "./hostEnvironment.ts"
import {
  GLOB_METACHARACTER,
  hashedInputs,
  type InputInventory,
  MAX_OBSERVED_INPUTS,
} from "./proofInputs.ts"
import { executionPathVariables } from "./runShell.ts"
import { withoutServiceSecrets } from "./serviceSecrets.ts"
import { SNAPSHOT_FRAME_WINDOW, SNAPSHOT_HASH_CONCURRENCY } from "./snapshotEntries.ts"
import type { FileObserver, RegularFileHash } from "./snapshotMeasurements.ts"
import type { Gate } from "./types.ts"

/** Previous digests could omit directory aliases and paths beneath a symlink. */
const DECLARED_INPUT_VERSION = 1

/**
 * The proof key's input digest: the declared input closure when the gate names
 * one, otherwise the checkout's complete content (HEAD plus every staged,
 * unstaged and untracked byte; ignored build output excluded).
 */
async function proofDigest(gate: Gate, directory: string, signal?: AbortSignal): Promise<string> {
  return (await proofRead(gate, directory, signal)).digest
}

/**
 * A proof key's digest and any available checkout snapshot, which a checked gate's
 * guard can take as its own.
 */
interface ProofRead {
  readonly digest: string
  readonly snapshot?: string
}

/** One read of a checkout, as the proof key of a gate without declared inputs and as its guard's snapshot. */
interface CheckoutProofRead extends ProofRead {
  readonly snapshot: string
}

/** Read the gate's proof inputs, using the caller's checkout snapshot when it has one. */
async function proofRead(
  gate: Gate,
  directory: string,
  signal?: AbortSignal,
  snapshot?: string,
): Promise<ProofRead> {
  if (gate.inputs) {
    return { digest: await inputDigest(gate, directory, signal), snapshot }
  }
  if (snapshot !== undefined) {
    return { digest: await checkoutDigestForSnapshot(gate, directory, snapshot), snapshot }
  }
  return await checkoutProofRead(gate, directory, signal)
}

/** Derive a gate proof digest from an already computed checkout {@link checkoutSnapshot}. */
async function checkoutDigestForSnapshot(
  gate: Gate,
  directory: string,
  snapshot: string,
): Promise<string> {
  return createHash("sha256")
    .update(
      JSON.stringify({
        directory,
        gate: gateExecutionIdentity(gate),
        environment: await gateEnvironment(directory),
        snapshot,
      }),
    )
    .digest("hex")
}

/**
 * Digest the gate, its directory, the host environment and the checkout's complete content, and
 * snapshot the checkout from the same read. The digest is the proof key of a gate without declared
 * inputs, whatever inputs `gate` declares, so a caller keys only such a gate by it.
 */
async function checkoutProofRead(
  gate: Gate,
  directory: string,
  signal?: AbortSignal,
  onFile?: FileObserver,
): Promise<CheckoutProofRead> {
  const snapshot = await checkoutSnapshot(directory, signal, "proof", { onFile })
  return { digest: await checkoutDigestForSnapshot(gate, directory, snapshot), snapshot }
}

/** Include all variables visible to a gate, with the same overrides as its shell. */
async function gateEnvironment(directory: string): Promise<[string, string | undefined][]> {
  const path = await executionPathVariables()
  return sortedProcessEnvironment({
    ...hostEnvironment(),
    ...executionVariables(buildDirectory(directory)),
    ...path,
  })
}

/** Order inherited variables independently of host locale after removing Git overrides and service secrets. */
function sortedProcessEnvironment(
  environment: HostEnvironment = hostEnvironment(),
): [string, string | undefined][] {
  const sanitized = withoutGitOverrides(withoutServiceSecrets(environment))
  return Object.entries(sanitized).sort(([left], [right]) => compareCodeUnits(left, right))
}

/**
 * Digest the gate, its directory, the host environment and every declared input's
 * path, mode and bytes; the checking mode is applied separately by the proof key.
 */
async function inputDigest(gate: Gate, directory: string, signal?: AbortSignal): Promise<string> {
  const entries = await hashedInputs(gate.inputs ?? [], directory, signal)
  return digestEntries(gate, directory, encodedInputs(entries).chunks)
}

/** Share expansions of identical patterns and hashes of overlapping paths until a possible write. */
function sweepInputReader(directory: string, signal?: AbortSignal) {
  const observed = new Map<string, RegularFileHash>()
  const onFile: FileObserver = (path, measured) => {
    if (observed.size < MAX_OBSERVED_INPUTS) {
      observed.set(path, measured)
    }
  }
  const inventory: InputInventory = { globs: new Map(), paths: 0, validated: new Map() }
  const closures = new Map<string, EncodedInputs>()
  const closure = async (patterns: string[]) => {
    const key = JSON.stringify(patterns)
    let hashed = closures.get(key)
    if (!hashed) {
      hashed = encodedInputs(
        await hashedInputs(patterns, directory, signal, { observed, onFile, inventory }),
      )
      closures.set(key, hashed)
    }
    return hashed
  }
  let previous: { gate: Gate; parts: EncodedInputs[] } | undefined
  const read = async (gate: Gate): Promise<string> => {
    signal?.throwIfAborted()
    const parts = await inputParts(gate.inputs ?? [], closure)
    previous = { gate, parts }
    return digestEntries(
      gate,
      directory,
      parts.flatMap((part) => part.chunks),
    )
  }
  function clear(): void {
    previous = undefined
    closures.clear()
    observed.clear()
    inventory.globs.clear()
    inventory.paths = 0
    inventory.validated.clear()
  }
  // Retain only path names through the command. Its guard can supply new
  // measurements of those paths, never an earlier digest or a glob expansion.
  function afterCommand(gate: Gate): AfterCommandInputs | undefined {
    const last = previous
    clear()
    if (last?.gate !== gate) {
      return
    }
    const { parts } = last
    if (parts.reduce((count, part) => count + part.paths.length, 0) < SNAPSHOT_HASH_CONCURRENCY) {
      return
    }
    const paths = new Set(parts.flatMap((part) => part.paths).slice(0, MAX_OBSERVED_INPUTS))
    return {
      onFile(path, measured) {
        if (paths.has(path)) {
          onFile(path, measured)
        }
      },
      read: () => read(gate),
    }
  }
  return { read, clear, afterCommand, observed, onFile }
}

type EncodedInputs = ReturnType<typeof encodedInputs>

/** Disjoint sorted ranges concatenate byte-for-byte. Interleaved ranges need the full sorted union. */
async function inputParts(
  patterns: string[],
  closure: (patterns: string[]) => Promise<EncodedInputs>,
): Promise<EncodedInputs[]> {
  const globs = patterns.filter((pattern) => GLOB_METACHARACTER.test(pattern))
  if (globs.length > 0 && globs.length < patterns.length) {
    const common = await closure(globs)
    const extra = await closure(patterns.filter((pattern) => !GLOB_METACHARACTER.test(pattern)))
    if (common.last === undefined || extra.first === undefined || common.last < extra.first) {
      return [common, extra]
    }
    if (extra.last !== undefined && common.first !== undefined && extra.last < common.first) {
      return [extra, common]
    }
  }
  return [await closure(patterns)]
}

/** Serialize a closure once, preserving the exact bytes of previously saved proof keys. */
function encodedInputs(entries: Awaited<ReturnType<typeof hashedInputs>>) {
  const chunks: Uint8Array[] = []
  const paths: string[] = []
  for (let start = 0; start < entries.length; start += SNAPSHOT_FRAME_WINDOW) {
    const sink = new Bun.ArrayBufferSink()
    for (const entry of entries.slice(start, start + SNAPSHOT_FRAME_WINDOW)) {
      if (paths.length < MAX_OBSERVED_INPUTS) {
        paths.push(entry.path)
      }
      sink.write(JSON.stringify([entry.path, entry.mode]))
      if (entry.digest !== undefined) {
        sink.write(entry.digest)
      }
    }
    chunks.push(new Uint8Array(sink.end()))
  }
  return { paths, chunks, first: entries[0]?.path, last: entries.at(-1)?.path }
}

async function digestEntries(gate: Gate, directory: string, chunks: Uint8Array[]): Promise<string> {
  const hash = createHash("sha256").update(
    JSON.stringify({
      directory,
      gate: gateExecutionIdentity(gate),
      environment: await gateEnvironment(directory),
      declaredInputVersion: DECLARED_INPUT_VERSION,
    }),
  )
  for (const chunk of chunks) {
    hash.update(chunk)
  }
  return hash.digest("hex")
}

/** Only the post-command guard feeds this reader, and only until the next possible write. */
interface AfterCommandInputs {
  onFile: FileObserver
  read: () => Promise<string>
}

export type { AfterCommandInputs, CheckoutProofRead, ProofRead }
export { checkoutProofRead, proofDigest, proofRead, sortedProcessEnvironment, sweepInputReader }

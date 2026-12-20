/** The proof key's input digest: a gate's declared input closure, or else the checkout's complete content. */
import { createHash } from "node:crypto"
import { checkoutSnapshot } from "./checkoutSnapshot.ts"
import { compareCodeUnits } from "./compare.ts"
import { BASH_PROGRAM, buildDirectory, executionVariables } from "./execution.ts"
import { gateExecutionIdentity } from "./gateFingerprint.ts"
import { withoutGitOverrides } from "./gitProcess.ts"
import { type HostEnvironment, hostEnvironment } from "./hostEnvironment.ts"
import { disjoint, type EncodedInputs, encodedInputs, mergedChunks } from "./proofFrames.ts"
import {
  GLOB_METACHARACTER,
  hashedInputs,
  type InputInventory,
  MAX_OBSERVED_INPUTS,
} from "./proofInputs.ts"
import { scriptPrograms } from "./proofScripts.ts"
import { executionPathVariables } from "./runShell.ts"
import { withoutServiceSecrets } from "./serviceSecrets.ts"
import { SNAPSHOT_HASH_CONCURRENCY } from "./snapshotEntries.ts"
import type { FileObserver, RegularFileHash } from "./snapshotMeasurements.ts"
import { proofPrograms } from "./toolchainCommands.ts"
import { programIdentities } from "./toolchains.ts"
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
  /** An incomplete key still detects drift, but cannot authorize reuse. */
  readonly bypass?: string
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
    const entries = await hashedInputs(gate.inputs, directory, signal)
    return { ...(await digestEntries(gate, directory, encodedInputs(entries).chunks)), snapshot }
  }
  if (snapshot !== undefined) {
    return checkoutDigestForSnapshot(gate, directory, snapshot)
  }
  return await checkoutProofRead(gate, directory, signal)
}

/** Derive a gate proof digest from an already computed checkout {@link checkoutSnapshot}. */
async function checkoutDigestForSnapshot(
  gate: Gate,
  directory: string,
  snapshot: string,
): Promise<CheckoutProofRead> {
  const environment = await proofEnvironment(directory, [gate])
  const digest = createHash("sha256")
    .update(
      JSON.stringify({
        directory,
        gate: gateExecutionIdentity(gate),
        environment,
        snapshot,
      }),
    )
    .digest("hex")
  return { digest, snapshot, bypass: environment.bypass }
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
  return checkoutDigestForSnapshot(gate, directory, snapshot)
}

/** Re-resolve programs on the shell's actual search path: an upgrade can leave PATH unchanged. */
async function proofEnvironment(
  directory: string,
  gates: Gate[],
  readiness?: { toolchains?: string[] },
) {
  const path = await executionPathVariables()
  const variables = sortedProcessEnvironment({
    ...hostEnvironment(),
    ...executionVariables(buildDirectory(directory)),
    ...path,
  })
  const { names, scripts, complete } = proofPrograms(gates)
  const env = Object.fromEntries(variables)
  const programs = await programIdentities(
    [BASH_PROGRAM, ...(readiness?.toolchains ?? []), ...names],
    directory,
    env,
  )
  if (env.BASH_ENV) {
    return {
      variables,
      programs,
      bypass: "Bash startup file can change the verification environment",
    }
  }
  if (!complete) {
    return { variables, programs, bypass: "command or working directory is not static" }
  }
  if (scripts.length === 0) {
    return { variables, programs }
  }
  if (readiness) {
    return {
      variables,
      programs,
      bypass: "checkout executable belongs to a fresh witness checkout",
    }
  }
  const local = await scriptPrograms(directory, scripts, env)
  return { variables, programs: [...programs, ...local.programs], bypass: local.bypass }
}

/** Order inherited variables independently of host locale after removing Git overrides and service secrets. */
function sortedProcessEnvironment(
  environment: HostEnvironment = hostEnvironment(),
): [string, string | undefined][] {
  const sanitized = withoutGitOverrides(withoutServiceSecrets(environment))
  return Object.entries(sanitized).sort(([left], [right]) => compareCodeUnits(left, right))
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
  const read = async (gate: Gate): Promise<ProofRead> => {
    signal?.throwIfAborted()
    const parts = await inputParts(gate.inputs ?? [], closure)
    previous = { gate, parts }
    return digestEntries(gate, directory, mergedChunks(parts))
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
      read: async () => (await read(gate)).digest,
    }
  }
  return { read, clear, afterCommand, observed, onFile }
}

/** Keep the shared glob expansion separate while both path indexes fit the observation bound. */
async function inputParts(
  patterns: string[],
  closure: (patterns: string[]) => Promise<EncodedInputs>,
): Promise<EncodedInputs[]> {
  const globs = patterns.filter((pattern) => GLOB_METACHARACTER.test(pattern))
  if (globs.length > 0 && globs.length < patterns.length) {
    const common = await closure(globs)
    const extra = await closure(patterns.filter((pattern) => !GLOB_METACHARACTER.test(pattern)))
    if ((common.indexed && extra.indexed) || disjoint(common, extra)) {
      return [common, extra]
    }
  }
  return [await closure(patterns)]
}

async function digestEntries(
  gate: Gate,
  directory: string,
  chunks: Uint8Array[],
): Promise<ProofRead> {
  const environment = await proofEnvironment(directory, [gate])
  const hash = createHash("sha256").update(
    JSON.stringify({
      directory,
      gate: gateExecutionIdentity(gate),
      environment,
      declaredInputVersion: DECLARED_INPUT_VERSION,
    }),
  )
  for (const chunk of chunks) {
    hash.update(chunk)
  }
  return { digest: hash.digest("hex"), bypass: environment.bypass }
}

/** Only the post-command guard feeds this reader, and only until the next possible write. */
interface AfterCommandInputs {
  onFile: FileObserver
  read: () => Promise<string>
}

export type { AfterCommandInputs, CheckoutProofRead, ProofRead }
export {
  checkoutProofRead,
  proofDigest,
  proofEnvironment,
  proofRead,
  sortedProcessEnvironment,
  sweepInputReader,
}

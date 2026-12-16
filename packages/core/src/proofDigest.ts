/** The proof key's input digest: a gate's declared input closure, or else the checkout's complete content. */
import { createHash } from "node:crypto"
import type { Stats } from "node:fs"
import { lstat, readdir, realpath } from "node:fs/promises"
import { dirname, join, resolve, sep } from "node:path"
import { checkoutSnapshot } from "./checkoutSnapshot.ts"
import { compareCodeUnits } from "./compare.ts"
import { buildDirectory, executionVariables } from "./execution.ts"
import { withoutGitOverrides } from "./gitProcess.ts"
import { type HostEnvironment, hostEnvironment } from "./hostEnvironment.ts"
import { journalTiming } from "./journal.ts"
import { executionPathVariables } from "./runShell.ts"
import { forEachSequentially, mapBounded } from "./sequential.ts"
import { withoutServiceSecrets } from "./serviceSecrets.ts"
import {
  hashRegularFile,
  RegularFileMismatchError,
  SNAPSHOT_HASH_CONCURRENCY,
} from "./snapshotEntries.ts"
import type { Gate } from "./types.ts"

/** Concurrent path validations while expanding declared gate inputs. */
const INPUT_PATH_CONCURRENCY = 16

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
      JSON.stringify({ directory, gate, environment: await gateEnvironment(directory), snapshot }),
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
): Promise<CheckoutProofRead> {
  const snapshot = await checkoutSnapshot(directory, signal)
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
  return digestEntries(gate, directory, await hashedInputs(gate.inputs ?? [], directory, signal))
}

/** Gates with identical patterns can share one read until a potential writer intervenes. */
function sweepInputReader(directory: string, signal?: AbortSignal) {
  const closures = new Map<string, Awaited<ReturnType<typeof hashedInputs>>>()
  const read = async (gate: Gate): Promise<string> => {
    signal?.throwIfAborted()
    const patterns = gate.inputs ?? []
    const key = JSON.stringify(patterns)
    let hashed = closures.get(key)
    if (!hashed) {
      hashed = await hashedInputs(patterns, directory, signal)
      closures.set(key, hashed)
    }
    return digestEntries(gate, directory, hashed)
  }
  return { read, clear: () => closures.clear() }
}

async function digestEntries(
  gate: Gate,
  directory: string,
  hashed: Awaited<ReturnType<typeof hashedInputs>>,
): Promise<string> {
  const hash = createHash("sha256").update(
    JSON.stringify({ directory, gate, environment: await gateEnvironment(directory) }),
  )
  for (const entry of hashed) {
    hash.update(JSON.stringify([entry.path, entry.mode]))
    if (entry.digest !== undefined) {
      hash.update(entry.digest)
    }
  }
  return hash.digest("hex")
}

async function hashedInputs(patterns: string[], directory: string, signal?: AbortSignal) {
  const started = performance.now()
  const matches = await inputPaths(patterns, directory, signal)
  const closure = await inputClosure(matches, directory, signal)
  const ordered = [...closure].sort(([left], [right]) => compareCodeUnits(left, right))
  const hashed = await mapBounded(
    ordered,
    SNAPSHOT_HASH_CONCURRENCY,
    async ([path, info], _, childSignal) => {
      let digest: Buffer | undefined
      if (info.isFile()) {
        digest = await fileHash(resolve(directory, path), path, info, childSignal)
      }
      return { path, mode: info.mode, digest }
    },
    { parent: signal },
  )
  signal?.throwIfAborted()
  journalTiming("proof.inputs", directory, started, { entries: hashed.length })
  return hashed
}

/**
 * Expand matched inputs into their complete closure: every matched directory
 * contributes all of its descendants, so editing, adding or deleting a file inside
 * a declared directory changes the proof key. Each entry is validated before any
 * descent, so nothing outside the checkout or behind a symlink is ever read.
 */
async function inputClosure(
  matches: ReadonlySet<string>,
  directory: string,
  signal?: AbortSignal,
): Promise<Map<string, Stats>> {
  const root = resolve(directory)
  const canonical = await realpath(directory)
  const closure = new Map<string, Stats>()
  const expandDirectory = async (dirPath: string): Promise<void> => {
    signal?.throwIfAborted()
    const entries = (await readdir(resolve(root, dirPath))).sort()
    const unseen = entries.filter((entry) => !closure.has(join(dirPath, entry)))
    const checked = await mapBounded(unseen, INPUT_PATH_CONCURRENCY, async (entry) => {
      signal?.throwIfAborted()
      const childPath = join(dirPath, entry)
      const info = await checkedDirectChild(childPath, root)
      return { childPath, info }
    })
    const subdirs: string[] = []
    for (const { childPath, info } of checked) {
      closure.set(childPath, info)
      if (info.isDirectory()) {
        subdirs.push(childPath)
      }
    }
    await forEachSequentially(subdirs, expandDirectory)
  }
  // A matched directory already covers its descendants, independent of glob order.
  const roots = [...matches].filter((path) => {
    let parent = dirname(path)
    while (parent !== "." && parent !== sep) {
      if (matches.has(parent)) {
        return false
      }
      parent = dirname(parent)
    }
    return true
  })
  const entries = await mapBounded(
    roots,
    INPUT_PATH_CONCURRENCY,
    async (path) => ({ path, info: await checkedInput(path, { root, canonical }) }),
    { parent: signal },
  )
  await forEachSequentially(entries, async ({ path, info }) => {
    closure.set(path, info)
    if (info.isDirectory()) {
      await expandDirectory(path)
    }
  })
  return closure
}

function assertValidInputStat(path: string, info: Stats): Stats {
  if (info.isSymbolicLink()) {
    // Symlink targets may be outside the declared closure; refuse unsafe reuse.
    throw new Error(
      `verification input '${path}' is a symlink; declare regular-file inputs instead`,
    )
  }
  if (!(info.isFile() || info.isDirectory())) {
    throw new Error(`verification input '${path}' is not a regular file or directory`)
  }
  return info
}

/** Validate a direct child under an already symlink-free canonical directory inside `root`. */
async function checkedDirectChild(path: string, root: string): Promise<Stats> {
  const absolute = resolve(root, path)
  if (absolute !== root && !absolute.startsWith(`${root}${sep}`)) {
    throw new Error(`verification input '${path}' is outside the checkout`)
  }
  return assertValidInputStat(path, await lstat(absolute))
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
  const info = assertValidInputStat(path, await lstat(absolute))
  if ((await realpath(absolute)) !== join(checkout.canonical, path)) {
    throw new Error(
      `verification input '${path}' traverses a symlink; declare regular-file inputs instead`,
    )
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

export type { CheckoutProofRead, ProofRead }
export {
  checkoutProofRead,
  gateEnvironment,
  proofDigest,
  proofRead,
  sortedProcessEnvironment,
  sweepInputReader,
}

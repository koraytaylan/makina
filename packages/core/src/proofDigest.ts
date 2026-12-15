/** The proof key's input digest: a gate's declared input closure, or else the checkout's complete content. */
import { createHash } from "node:crypto"
import type { Stats } from "node:fs"
import { lstat, readdir, realpath } from "node:fs/promises"
import { join, resolve, sep } from "node:path"
import { checkoutSnapshot } from "./checkoutSnapshot.ts"
import { compareCodeUnits } from "./compare.ts"
import { withoutGitOverrides } from "./gitProcess.ts"
import { type HostEnvironment, hostEnvironment } from "./hostEnvironment.ts"
import { forEachSequentially, mapBounded } from "./sequential.ts"
import { withoutServiceSecrets } from "./serviceSecrets.ts"
import { hashRegularFile, RegularFileMismatchError } from "./snapshotEntries.ts"
import type { Gate } from "./types.ts"

/** Concurrent regular-file hashes while digesting declared gate inputs. */
const INPUT_HASH_CONCURRENCY = 16

/**
 * Volatile session, shell and terminal variables that vary across host invocations without
 * changing what a gate or readiness proof runs.
 */
const VOLATILE_ENV_NAMES: ReadonlySet<string> = new Set([
  "SHLVL",
  "PWD",
  "OLDPWD",
  "TMPDIR",
  "TERM_SESSION_ID",
  "ITERM_SESSION_ID",
  "WINDOWID",
])

/** Variable prefixes set by interactive hosts, editors and telemetry that do not affect proof outcomes. */
const VOLATILE_ENV_PREFIXES = ["CLAUDE_CODE_", "OPENCODE_", "VSCODE_", "OTEL_"] as const

function isVolatileProofVariable(name: string): boolean {
  if (VOLATILE_ENV_NAMES.has(name)) {
    return true
  }
  return VOLATILE_ENV_PREFIXES.some((prefix) => name.startsWith(prefix))
}

/**
 * The proof key's input digest: the declared input closure when the gate names
 * one, otherwise the checkout's complete content (HEAD plus every staged,
 * unstaged and untracked byte; ignored build output excluded).
 */
async function proofDigest(gate: Gate, directory: string, signal?: AbortSignal): Promise<string> {
  return (await proofRead(gate, directory, signal)).digest
}

/**
 * A proof key's digest and, when the gate keys on its checkout, the checkout snapshot
 * (checkoutSnapshot.ts) of that same read, which a checked gate's guard can take as its own.
 */
interface ProofRead {
  readonly digest: string
  readonly snapshot?: string
}

/** One read of a checkout, as the proof key of a gate without declared inputs and as its guard's snapshot. */
interface CheckoutProofRead extends ProofRead {
  readonly snapshot: string
}

/** The {@link proofDigest} of a gate, with the checkout snapshot of the same read when it keys on its checkout. */
async function proofRead(gate: Gate, directory: string, signal?: AbortSignal): Promise<ProofRead> {
  if (gate.inputs) {
    return { digest: await inputDigest(gate, directory, signal) }
  }
  return await checkoutProofRead(gate, directory)
}

/** Derive a gate proof digest from an already computed checkout {@link checkoutSnapshot}. */
function checkoutDigestForSnapshot(gate: Gate, directory: string, snapshot: string): string {
  return createHash("sha256")
    .update(JSON.stringify({ directory, gate, environment: sortedProcessEnvironment(), snapshot }))
    .digest("hex")
}

/**
 * Digest the gate, its directory, the host environment and the checkout's complete content, and
 * snapshot the checkout from the same read. The digest is the proof key of a gate without declared
 * inputs, whatever inputs `gate` declares, so a caller keys only such a gate by it.
 */
async function checkoutProofRead(gate: Gate, directory: string): Promise<CheckoutProofRead> {
  const snapshot = await checkoutSnapshot(directory)
  return { digest: checkoutDigestForSnapshot(gate, directory, snapshot), snapshot }
}

/**
 * The host environment that affects a proof, in code-unit order independent of host locale:
 * Git overrides, registered service secrets, and volatile session/terminal variables are excluded
 * so identical proofs reuse across sessions and restarts.
 */
function sortedProcessEnvironment(
  environment: HostEnvironment = hostEnvironment(),
): [string, string | undefined][] {
  const sanitized = withoutGitOverrides(withoutServiceSecrets(environment))
  return Object.entries(sanitized)
    .filter(([name]) => !isVolatileProofVariable(name))
    .sort(([left], [right]) => compareCodeUnits(left, right))
}

/**
 * Digest the gate, its directory, the host environment and every declared input's
 * path, mode and bytes; the checking mode is applied separately by the proof key.
 */
async function inputDigest(gate: Gate, directory: string, signal?: AbortSignal): Promise<string> {
  const matches = await inputPaths(gate.inputs ?? [], directory, signal)
  const closure = await inputClosure([...matches], directory, signal)
  const hash = createHash("sha256").update(
    JSON.stringify({ directory, gate, environment: sortedProcessEnvironment() }),
  )
  const ordered = [...closure].sort(([left], [right]) => compareCodeUnits(left, right))
  const hashed = await mapBounded(ordered, INPUT_HASH_CONCURRENCY, async ([path, info]) => {
    signal?.throwIfAborted()
    let digest: Buffer | undefined
    if (info.isFile()) {
      digest = await fileHash(resolve(directory, path), path, info, signal)
    }
    return { path, mode: info.mode, digest }
  })
  signal?.throwIfAborted()
  for (const entry of hashed) {
    hash.update(JSON.stringify([entry.path, entry.mode]))
    if (entry.digest !== undefined) {
      hash.update(entry.digest)
    }
  }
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
  const expandDirectory = async (dirPath: string): Promise<void> => {
    signal?.throwIfAborted()
    const entries = (await readdir(resolve(root, dirPath))).sort()
    const unseen = entries.filter((entry) => !closure.has(join(dirPath, entry)))
    const checked = await mapBounded(unseen, INPUT_HASH_CONCURRENCY, async (entry) => {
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
  const visit = async (path: string): Promise<void> => {
    signal?.throwIfAborted()
    if (closure.has(path)) {
      return
    }
    const info = await checkedInput(path, { root, canonical })
    closure.set(path, info)
    if (info.isDirectory()) {
      await expandDirectory(path)
    }
  }
  await forEachSequentially(matches, visit)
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
  checkoutDigestForSnapshot,
  checkoutProofRead,
  proofDigest,
  proofRead,
  sortedProcessEnvironment,
}

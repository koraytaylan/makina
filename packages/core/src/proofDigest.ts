/** The proof key's input digest: a gate's declared input closure, or else the checkout's complete content. */
import { createHash } from "node:crypto"
import type { Stats } from "node:fs"
import { lstat, readdir, realpath } from "node:fs/promises"
import { join, resolve, sep } from "node:path"
import { frameRepository } from "./checkoutSnapshot.ts"
import { compareCodeUnits } from "./compare.ts"
import { type HostEnvironment, hostEnvironment } from "./hostEnvironment.ts"
import { forEachSequentially } from "./sequential.ts"
import { hashRegularFile, RegularFileMismatchError } from "./snapshotEntries.ts"
import type { Gate } from "./types.ts"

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
 * path, mode and bytes; the checking mode is applied separately by the proof key.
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

export { proofDigest, sortedProcessEnvironment }

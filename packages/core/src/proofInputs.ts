import type { Stats } from "node:fs"
import { lstat, readdir, realpath } from "node:fs/promises"
import { dirname, join, normalize, resolve, sep } from "node:path"
import { compareCodeUnits } from "./compare.ts"
import { canonicalPathFromBase } from "./fsCanonicalPath.ts"
import { lstatIfPresent } from "./fsPath.ts"
import { journalTiming } from "./journal.ts"
import { recordRunWork } from "./runTiming.ts"
import { forEachSequentially, mapBounded } from "./sequential.ts"
import {
  hashRegularFile,
  RegularFileMismatchError,
  SNAPSHOT_HASH_CONCURRENCY,
} from "./snapshotEntries.ts"
import {
  type FileMeasurements,
  matchingFile,
  type RegularFileHash,
} from "./snapshotMeasurements.ts"

/** Concurrent path validations while expanding declared gate inputs. */
const INPUT_PATH_CONCURRENCY = 16
const MAX_OBSERVED_INPUTS = 100_000
const GLOB_METACHARACTER = /[?*[\]{}]/u
const TRAILING_SEPARATOR = /\/$/u
const TRAILING_DOT_SEGMENT = /\/\.\/*$/u

/** Validated inputs belong to one read-only interval, never to a previous checkout scan. */
interface InputInventory {
  globs: Map<string, string[]>
  paths: number
  validated: Map<string, Stats>
}

interface InputEntry {
  path: string
  mode: number
  digest?: Buffer
}

/** Read the paths, modes and file hashes of a gate's declared input closure in digest order. */
async function hashedInputs(
  patterns: string[],
  directory: string,
  signal?: AbortSignal,
  { observed, onFile, inventory }: FileMeasurements & { inventory?: InputInventory } = {},
) {
  const started = performance.now()
  const matches = await inputPaths(patterns, directory, signal, inventory)
  const closure = await inputClosure(matches, directory, signal, inventory?.validated)
  const pending: { entry: InputEntry; info: Stats }[] = []
  const entries: InputEntry[] = []
  for (const [path, info] of closure) {
    const entry: InputEntry = { path, mode: info.mode }
    entries.push(entry)
    if (info.isFile()) {
      if (inventory && inventory.validated.size < MAX_OBSERVED_INPUTS) {
        inventory.validated.set(path, info)
      }
      const measured = matchingFile(observed?.get(path), info)
      if (measured) {
        entry.digest = measured.digest
      } else {
        pending.push({ entry, info })
      }
    }
  }
  await mapBounded(
    pending,
    SNAPSHOT_HASH_CONCURRENCY,
    async ({ entry, info }, _, childSignal) => {
      const { path } = entry
      const measured = await fileHash(resolve(directory, path), path, info, childSignal)
      onFile?.(path, measured)
      entry.digest = measured.digest
    },
    { parent: signal },
  )
  signal?.throwIfAborted()
  entries.sort((a, b) => compareCodeUnits(a.path, b.path))
  recordRunWork({ inputMs: performance.now() - started })
  journalTiming("proof.inputs", directory, started, { entries: entries.length })
  return entries
}

/**
 * Expand matched inputs into their complete closure: every matched directory
 * contributes all of its descendants, so editing, adding or deleting a file inside
 * a declared directory changes the proof key. Each entry is validated before any
 * descent, so nothing outside the checkout or behind a symlink is ever read.
 */
async function inputClosure(
  matches: ReadonlyMap<string, "glob" | "literal">,
  directory: string,
  signal?: AbortSignal,
  validated?: ReadonlyMap<string, Stats>,
): Promise<Map<string, Stats>> {
  const root = resolve(directory)
  const checkout = {
    root,
    canonical: await realpath(directory),
    parents: new Map<string, Promise<boolean>>(),
  }
  const closure = new Map<string, Stats>()
  const expandDirectory = async (dirPath: string): Promise<void> => {
    signal?.throwIfAborted()
    const entries = (await readdir(resolve(root, dirPath))).sort()
    const unseen = entries.filter((entry) => !closure.has(join(dirPath, entry)))
    const checked = await mapBounded(unseen, INPUT_PATH_CONCURRENCY, async (entry) => {
      signal?.throwIfAborted()
      const childPath = join(dirPath, entry)
      const info = validated?.get(childPath) ?? (await checkedDirectChild(childPath, root))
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
  const roots = [...matches].filter(([path, kind]) => {
    let parent = dirname(path)
    while (parent !== "." && parent !== sep) {
      if (matches.has(parent)) {
        return false
      }
      parent = dirname(parent)
    }
    const known = validated?.get(path)
    if (kind === "glob" && known) {
      closure.set(path, known)
      return false
    }
    return true
  })
  const entries = await mapBounded(
    roots,
    INPUT_PATH_CONCURRENCY,
    async ([path, kind]) => ({
      path,
      info: await checkedInput(path, checkout, kind === "literal"),
    }),
    { parent: signal },
  )
  const directories: string[] = []
  for (const { path, info } of entries) {
    if (info) {
      closure.set(path, info)
      if (info.isDirectory()) {
        directories.push(path)
      }
    }
  }
  await forEachSequentially(directories, expandDirectory)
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

/** Validate an input inside the checkout, checking symlink ancestors even if a literal is absent. */
async function checkedInput(
  path: string,
  checkout: { root: string; canonical: string; parents: Map<string, Promise<boolean>> },
  allowAbsent: boolean,
): Promise<Stats | undefined> {
  const absolute = resolve(checkout.root, path)
  if (!absolute.startsWith(`${checkout.root}${sep}`)) {
    throw new Error(`verification input '${path}' is outside the checkout`)
  }
  let info: Stats | undefined
  if (allowAbsent) {
    info = await lstatIfPresent(absolute)
  } else {
    info = await lstat(absolute)
  }
  let canonical: boolean
  if (info) {
    assertValidInputStat(path, info)
    if (allowAbsent) {
      canonical = (await realpath(absolute)) === join(checkout.canonical, path)
    } else {
      // Globs enumerate the entry itself. As with readdir, lstat rejects a
      // final link and siblings share the check of their parent directory.
      const parent = dirname(path)
      let actual = checkout.parents.get(parent)
      if (!actual) {
        actual = realpath(dirname(absolute)).then(
          (resolved) => resolved === join(checkout.canonical, parent),
        )
        checkout.parents.set(parent, actual)
      }
      canonical = await actual
    }
  } else {
    canonical =
      (await canonicalPathFromBase(checkout.canonical, path)) === join(checkout.canonical, path)
  }
  if (!canonical) {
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
  inventory?: InputInventory,
): Promise<Map<string, "glob" | "literal">> {
  const paths = new Map<string, "glob" | "literal">()
  await forEachSequentially(patterns, async (pattern) => {
    signal?.throwIfAborted()
    const normalized = normalize(pattern)
    if (!GLOB_METACHARACTER.test(normalized)) {
      // A literal must reach lstat even if Bun.Glob would silently skip it.
      const literal = normalized.replace(TRAILING_SEPARATOR, "")
      if (!paths.has(literal)) {
        paths.set(literal, "literal")
      }
      return
    }
    const glob = normalizedGlob(pattern, normalized)
    const cached = inventory?.globs.get(glob)
    if (cached) {
      for (const path of cached) {
        paths.set(path, "glob")
      }
      return
    }
    const matches: string[] = []
    const options = { cwd: directory, dot: true, onlyFiles: false }
    for await (const path of new Bun.Glob(glob).scan(options)) {
      signal?.throwIfAborted()
      const match = normalize(path)
      paths.set(match, "glob")
      matches.push(match)
    }
    if (inventory && inventory.paths + matches.length <= MAX_OBSERVED_INPUTS) {
      inventory.globs.set(glob, matches)
      inventory.paths += matches.length
    }
  })
  return paths
}

/** Preserve glob directory suffixes and a literal leading bang after normalizing the path. */
function normalizedGlob(pattern: string, normalized: string): string {
  let glob = normalized
  if (glob.startsWith("!")) {
    glob = `./${glob}`
  }
  if (!glob.endsWith("/") && TRAILING_DOT_SEGMENT.test(pattern)) {
    glob += "/"
  }
  return glob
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
): Promise<RegularFileHash> {
  try {
    return await hashRegularFile(absolute, { expected: checked, signal })
  } catch (error) {
    if (!(error instanceof RegularFileMismatchError)) {
      throw error
    }
    throw new Error(`verification input '${declared}' changed while its proof key was computed`, {
      cause: error,
    })
  }
}

export type { InputInventory }
export { GLOB_METACHARACTER, hashedInputs, MAX_OBSERVED_INPUTS }

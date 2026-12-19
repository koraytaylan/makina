import { createHash, type Hash } from "node:crypto"
import { closeSync, fstatSync, open, type Stats } from "node:fs"
import { readdir, readlink } from "node:fs/promises"
import { dirname, join } from "node:path"
import { promisify } from "node:util"
import { compareCodeUnits } from "./compare.ts"
import { BOUNDED_READ_FLAGS, READ_DESCRIPTOR, readSizedBytes } from "./fsBoundedRead.ts"
import { isAbsentPathError, lstatIfPresent, unlessAbsent } from "./fsPath.ts"
import { mapBounded, REPEAT, repeatSequentially } from "./sequential.ts"
import { sha256Hex } from "./sha256.ts"
import {
  type FileMeasurements,
  type FileObserver,
  matchingFile,
  type RegularFileHash,
} from "./snapshotMeasurements.ts"

const READ_CHUNK_BYTES = 65_536
const SNAPSHOT_HASH_CONCURRENCY = 32
const TREE_SCAN_CONCURRENCY = 16
const SNAPSHOT_FRAME_WINDOW = 2048
const OPEN_DESCRIPTOR = promisify(open)

/** A tracked path below a replaced directory is missing, even if a replacement link leads to a file. */
function checkoutEntryReader(
  directory: string,
  needsLstat?: ReadonlySet<string>,
  measurements: FileMeasurements = {},
) {
  const parents = new Map([[".", Promise.resolve(true)]])
  const present = (path: string): Promise<boolean> => {
    let check = parents.get(path)
    if (!check) {
      check = present(dirname(path)).then(
        async (found) =>
          found && (await lstatIfPresent(join(directory, path)))?.isDirectory() === true,
      )
      parents.set(path, check)
    }
    return check
  }
  return async (path: string, _index: number, signal: AbortSignal): Promise<SnapshotEntry> => {
    if (!(await present(dirname(path)))) {
      return { path, kind: "missing" }
    }
    if (needsLstat && !needsLstat.has(path) && !measurements.observed?.has(path)) {
      return regularFileEntry(join(directory, path), path, signal, measurements.onFile)
    }
    return snapshotEntry(directory, path, signal, measurements)
  }
}

/** Content-free description of one checkout entry; `digest` covers regular-file bytes or a link target. */
interface SnapshotEntry {
  path: string
  kind: "missing" | "file" | "symlink" | "directory" | "special"
  mode?: number
  bytes?: number
  digest?: string
}

/** What a record is fed into: a running hash, or several fed the same bytes at once. */
type HashSink = Pick<Hash, "update">

/** Feed one length-prefixed record so adjacent streams or files can never alias one another. */
function frameRecord(hash: HashSink, value: string | Uint8Array): void {
  hash.update(`${Buffer.byteLength(value)}:`)
  hash.update(value)
}

/**
 * Describe a checkout-relative entry without following links or blocking on
 * special files: regular files are streamed through SHA-256 with bounded
 * memory, links record their target, and vanished entries are recorded as
 * missing rather than refused.
 */
async function snapshotEntry(
  root: string,
  path: string,
  signal?: AbortSignal,
  { onFile, observed }: FileMeasurements = {},
): Promise<SnapshotEntry> {
  const file = join(root, path)
  // A parent replaced by a file (`ENOTDIR`) vanished the entry just as `ENOENT` does.
  const info = await lstatIfPresent(file)
  if (!info) {
    return { path, kind: "missing" }
  }
  if (info.isSymbolicLink()) {
    return linkEntry(file, path, info)
  }
  if (info.isDirectory()) {
    return { path, kind: "directory", mode: info.mode }
  }
  if (!info.isFile()) {
    return { path, kind: "special", mode: info.mode }
  }
  const measured = matchingFile(observed?.get(path), info)
  if (measured) {
    return measuredEntry(path, measured)
  }
  return regularFileEntry(file, path, signal, onFile)
}

async function linkEntry(file: string, path: string, info: Stats): Promise<SnapshotEntry> {
  const target = await readlink(file, { encoding: "buffer" })
  return { path, kind: "symlink", mode: info.mode, digest: sha256Hex(target) }
}

/** Every path under `directory`, relative to it, without entering a link; a directory that vanished holds none. */
async function treePaths(directory: string, signal?: AbortSignal, prefix = ""): Promise<string[]> {
  const entries = await unlessAbsent(readdir(join(directory, prefix), { withFileTypes: true }), [])
  const below = await mapBounded(
    entries,
    TREE_SCAN_CONCURRENCY,
    async (entry, _, childSignal) => {
      const path = join(prefix, entry.name)
      if (entry.isDirectory()) {
        return [path, ...(await treePaths(directory, childSignal, path))]
      }
      return [path]
    },
    { parent: signal },
  )
  return below.flat()
}

/**
 * Frame everything under `directory` as plain files: the count of its paths, then each path's entry in
 * sorted order, read as {@link snapshotEntry} reads it. Nothing under it is run or followed, so a
 * repository there is read without Git: its own Git directory is files like any other, and none of its
 * files is left out as ignored.
 */
async function frameTree(hash: HashSink, directory: string, signal?: AbortSignal): Promise<void> {
  const paths = (await treePaths(directory, signal)).sort(compareCodeUnits)
  await framePathEntries(
    hash,
    paths,
    (path, _, childSignal) => snapshotEntry(directory, path, childSignal),
    { signal },
  )
}

/** Frame the count of `paths` and then each path's entry record in sorted order, `visit` seeing each after it. */
async function frameEntries(
  hash: HashSink,
  directory: string,
  paths: Iterable<string>,
  options: FileMeasurements & {
    visit: EntryVisitor
    signal?: AbortSignal
    needsLstat?: ReadonlySet<string>
  },
): Promise<void> {
  const sorted = [...paths].sort(compareCodeUnits)
  const reader = checkoutEntryReader(directory, options.needsLstat, options)
  await framePathEntries(hash, sorted, reader, options)
}

type EntryVisitor = (path: string, entry: SnapshotEntry) => Promise<void> | void

/** Read and frame sorted windows, retaining only one window's file digests at a time. */
function framePathEntries(
  hash: HashSink,
  paths: readonly string[],
  reader: (path: string, index: number, signal: AbortSignal) => Promise<SnapshotEntry>,
  { visit, signal }: { visit?: EntryVisitor; signal?: AbortSignal },
): Promise<void> {
  frameRecord(hash, String(paths.length))
  return repeatSequentially<void>(async (index) => {
    const start = index * SNAPSHOT_FRAME_WINDOW
    if (start >= paths.length) {
      return
    }
    const measured = await mapBounded(
      paths.slice(start, start + SNAPSHOT_FRAME_WINDOW),
      SNAPSHOT_HASH_CONCURRENCY,
      reader,
      { parent: signal },
    )
    await frameMeasuredEntries(hash, measured, visit, signal)
    return REPEAT
  })
}

/** Frame in sorted order without a promise per file. Pause only for an asynchronous visitor. */
function frameMeasuredEntries(
  hash: HashSink,
  entries: readonly SnapshotEntry[],
  visit?: EntryVisitor,
  signal?: AbortSignal,
): Promise<void> {
  const remaining = entries.values()
  return repeatSequentially<void>(() => {
    for (const entry of remaining) {
      signal?.throwIfAborted()
      frameRecord(hash, JSON.stringify(entry))
      const pending = visit?.(entry.path, entry)
      if (pending !== undefined) {
        return pending.then((): typeof REPEAT => REPEAT)
      }
    }
    return Promise.resolve()
  })
}

function measuredEntry(path: string, { info, bytes, digest }: RegularFileHash): SnapshotEntry {
  return { path, kind: "file", mode: info.mode, bytes, digest: digest.toString("hex") }
}

async function regularFileEntry(
  file: string,
  path: string,
  signal?: AbortSignal,
  onFile?: FileObserver,
): Promise<SnapshotEntry> {
  try {
    const measured = await hashRegularFile(file, { signal })
    onFile?.(path, measured)
    return measuredEntry(path, measured)
  } catch (error) {
    if (error instanceof RegularFileMismatchError) {
      if (error.info.isDirectory()) {
        return { path, kind: "directory", mode: error.info.mode }
      }
      return { path, kind: "special", mode: error.info.mode }
    }
    if (isAbsentPathError(error)) {
      return { path, kind: "missing" }
    }
    if ((error as NodeJS.ErrnoException).code === "ELOOP") {
      const info = await lstatIfPresent(file)
      if (info?.isSymbolicLink()) {
        return linkEntry(file, path, info)
      }
    }
    throw error
  }
}

/** The opened path no longer names a regular file, or not the expected one. */
class RegularFileMismatchError extends Error {
  /** Status of the handle that was actually opened. */
  readonly info: Stats

  constructor(path: string, info: Stats) {
    super(`'${path}' is not the expected regular file`)
    this.info = info
  }
}

/**
 * Stream a regular file through SHA-256 with bounded memory, without following
 * a final link or blocking on a FIFO: the opened handle itself must be a
 * regular file and, when `expected` is given, the same device and inode, so a
 * path swapped after an earlier `lstat` fails closed. `signal` is checked
 * between chunks.
 * @throws {RegularFileMismatchError} When the handle is not a regular file or
 *   not the expected one.
 * @throws The open error (for example `ENOENT`, or `ELOOP` for a link), or the
 *   abort reason when `signal` aborts.
 */
async function hashRegularFile(
  path: string,
  options: { expected?: Stats; signal?: AbortSignal } = {},
): Promise<RegularFileHash> {
  const { expected, signal } = options
  signal?.throwIfAborted()
  // Skip a FileHandle and its close queue per file. Open and bulk reads
  // stay asynchronous, and no read outlives the descriptor.
  const handle = await OPEN_DESCRIPTOR(path, BOUNDED_READ_FLAGS)
  try {
    const info = fstatSync(handle)
    if (
      !info.isFile() ||
      (expected !== undefined && (info.dev !== expected.dev || info.ino !== expected.ino))
    ) {
      throw new RegularFileMismatchError(path, info)
    }
    // Most tracked files fit in one chunk. Hash those in one shot.
    if (info.size < READ_CHUNK_BYTES) {
      const chunk = await readSizedBytes(handle, info.size, READ_CHUNK_BYTES)
      signal?.throwIfAborted()
      if (chunk.length <= READ_CHUNK_BYTES) {
        return { info, bytes: chunk.length, digest: Bun.CryptoHasher.hash("sha256", chunk) }
      }
    }
    const hash = createHash("sha256")
    let bytes = 0
    const buffer = Buffer.alloc(READ_CHUNK_BYTES)
    return await repeatSequentially<RegularFileHash>(async () => {
      signal?.throwIfAborted()
      const { bytesRead } = await READ_DESCRIPTOR(handle, buffer, 0, buffer.length, bytes)
      if (bytesRead === 0) {
        signal?.throwIfAborted()
        return { info, bytes, digest: hash.digest() }
      }
      hash.update(buffer.subarray(0, bytesRead))
      bytes += bytesRead
      return REPEAT
    })
  } finally {
    closeSync(handle)
  }
}

export type { EntryVisitor, HashSink, SnapshotEntry }
export {
  checkoutEntryReader,
  frameEntries,
  frameMeasuredEntries,
  frameRecord,
  frameTree,
  hashRegularFile,
  READ_CHUNK_BYTES,
  RegularFileMismatchError,
  SNAPSHOT_FRAME_WINDOW,
  SNAPSHOT_HASH_CONCURRENCY,
  snapshotEntry,
}

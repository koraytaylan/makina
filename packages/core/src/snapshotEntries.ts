import { createHash, type Hash } from "node:crypto"
import type { Stats } from "node:fs"
import { open, readdir, readlink } from "node:fs/promises"
import { dirname, join } from "node:path"
import { compareCodeUnits } from "./compare.ts"
import { BOUNDED_READ_FLAGS, readSizedBytes } from "./fsBoundedRead.ts"
import { isAbsentPathError, lstatIfPresent, unlessAbsent } from "./fsPath.ts"
import { mapBounded, REPEAT, repeatSequentially } from "./sequential.ts"
import { sha256Hex } from "./sha256.ts"

const READ_CHUNK_BYTES = 65_536
const SNAPSHOT_HASH_CONCURRENCY = 16

/** A tracked path below a replaced directory is missing, even if a replacement link leads to a file. */
function checkoutEntryReader(directory: string) {
  const parents = new Map<string, Promise<boolean>>()
  const present = async (path: string): Promise<boolean> => {
    if (path === ".") {
      return true
    }
    let check = parents.get(path)
    if (!check) {
      check = present(dirname(path)).then(
        async (found) =>
          found && (await lstatIfPresent(join(directory, path)))?.isDirectory() === true,
      )
      parents.set(path, check)
    }
    return await check
  }
  return async (path: string, _index: number, signal: AbortSignal): Promise<SnapshotEntry> => {
    if (!(await present(dirname(path)))) {
      return { path, kind: "missing" }
    }
    return snapshotEntry(directory, path, signal)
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
): Promise<SnapshotEntry> {
  const file = join(root, path)
  // A parent replaced by a file (`ENOTDIR`) vanished the entry just as `ENOENT` does.
  const info = await lstatIfPresent(file)
  if (!info) {
    return { path, kind: "missing" }
  }
  if (info.isSymbolicLink()) {
    const target = await readlink(file, { encoding: "buffer" })
    return { path, kind: "symlink", mode: info.mode, digest: sha256Hex(target) }
  }
  if (info.isDirectory()) {
    return { path, kind: "directory", mode: info.mode }
  }
  if (!info.isFile()) {
    return { path, kind: "special", mode: info.mode }
  }
  return regularFileEntry(file, path, signal)
}

/** Every path under `directory`, relative to it, without entering a link; a directory that vanished holds none. */
async function treePaths(directory: string, signal?: AbortSignal, prefix = ""): Promise<string[]> {
  const entries = await unlessAbsent(readdir(join(directory, prefix), { withFileTypes: true }), [])
  const below = await mapBounded(
    entries,
    SNAPSHOT_HASH_CONCURRENCY,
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
  frameRecord(hash, String(paths.length))
  const measured = await mapBounded(
    paths,
    SNAPSHOT_HASH_CONCURRENCY,
    (path, _, childSignal) => snapshotEntry(directory, path, childSignal),
    { parent: signal },
  )
  await frameMeasuredEntries(hash, measured, undefined, signal)
}

type EntryVisitor = (path: string, entry: SnapshotEntry) => Promise<void> | void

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

async function regularFileEntry(
  file: string,
  path: string,
  signal?: AbortSignal,
): Promise<SnapshotEntry> {
  try {
    const { info, bytes, digest } = await hashRegularFile(file, { signal })
    return { path, kind: "file", mode: info.mode, bytes, digest: digest.toString("hex") }
  } catch (error) {
    if (error instanceof RegularFileMismatchError) {
      return { path, kind: "special", mode: error.info.mode }
    }
    if (isAbsentPathError(error) || (error as NodeJS.ErrnoException).code === "ELOOP") {
      return { path, kind: "missing" }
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

/** Status, length and SHA-256 digest of one regular file read through a single handle. */
interface RegularFileHash {
  info: Stats
  bytes: number
  digest: Buffer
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
  const handle = await open(path, BOUNDED_READ_FLAGS)
  try {
    const info = await handle.stat()
    if (
      !info.isFile() ||
      (expected !== undefined && (info.dev !== expected.dev || info.ino !== expected.ino))
    ) {
      throw new RegularFileMismatchError(path, info)
    }
    // Most tracked files fit in one chunk. Avoid allocating a stream for each of them.
    if (info.size < READ_CHUNK_BYTES) {
      const chunk = await readSizedBytes(handle, info.size, READ_CHUNK_BYTES)
      signal?.throwIfAborted()
      if (chunk.length <= READ_CHUNK_BYTES) {
        return { info, bytes: chunk.length, digest: Bun.CryptoHasher.hash("sha256", chunk) }
      }
    }
    const hash = createHash("sha256")
    let bytes = 0
    const stream = handle.createReadStream({
      autoClose: false,
      highWaterMark: READ_CHUNK_BYTES,
      start: 0,
    })
    for await (const chunk of stream as AsyncIterable<Buffer>) {
      signal?.throwIfAborted()
      hash.update(chunk)
      bytes += chunk.byteLength
    }
    signal?.throwIfAborted()
    return { info, bytes, digest: hash.digest() }
  } finally {
    await handle.close()
  }
}

export type { EntryVisitor, HashSink, SnapshotEntry }
export {
  checkoutEntryReader,
  frameMeasuredEntries,
  frameRecord,
  frameTree,
  hashRegularFile,
  RegularFileMismatchError,
  SNAPSHOT_HASH_CONCURRENCY,
  snapshotEntry,
}

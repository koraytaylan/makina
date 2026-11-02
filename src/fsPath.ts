import { randomUUID } from "node:crypto"
import { constants, lstatSync, readlinkSync, realpathSync, type Stats } from "node:fs"
import {
  chmod,
  type FileHandle,
  lstat,
  open,
  readlink,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises"
import { basename, dirname, join, resolve } from "node:path"
import { failAfterCleanup } from "./dispose.ts"
import { asRefusal } from "./errorMessage.ts"
import { REPEAT, repeatSequentially } from "./sequential.ts"

/** Owner read/write only, for host state that other local users must not read. */
const PRIVATE_FILE_MODE = 0o600
/** Owner-only directory access, for host state directories other local users must not list. */
const PRIVATE_DIRECTORY_MODE = 0o700

/** Directory fsync is unsupported on some platforms and filesystems; durability then rests on rename. */
const UNSUPPORTED_DIRECTORY_SYNC_CODES: ReadonlySet<string> = new Set([
  "EINVAL",
  "ENOTSUP",
  "EISDIR",
])
/** Stat error codes that prove a path is absent: it, or a parent position, does not exist as a directory. */
const ABSENT_PATH_CODES: ReadonlySet<string> = new Set(["ENOENT", "ENOTDIR"])

/**
 * Whether a filesystem error proves its path absent (ENOENT or ENOTDIR). Any
 * other failure, such as EACCES or EIO, is not proof of absence, so callers
 * that treat absence as a benign state fail closed on it.
 */
function isAbsentPathError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code
  return code !== undefined && ABSENT_PATH_CODES.has(code)
}

/**
 * Whether a filesystem error is ENOENT alone: the path, or a parent directory
 * of it, does not exist. Unlike {@link isAbsentPathError} an ENOTDIR (a parent
 * that is not a directory) is not treated as missing, so callers that read
 * host-owned state fail closed on that malformed layout.
 */
function isMissingFileError(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === "ENOENT"
}

/**
 * Settle with `work`'s value, or with `fallback` (undefined when omitted) when
 * it rejects with ENOENT ({@link isMissingFileError}); every other rejection,
 * such as EACCES, EIO or ENOTDIR, propagates unchanged.
 */
function unlessMissing<T, F = undefined>(work: Promise<T>, fallback?: F): Promise<T | F> {
  return work.catch((error: unknown) => {
    if (!isMissingFileError(error)) {
      throw error
    }
    return fallback as F
  })
}

/**
 * Settle with `work`'s value, or with `fallback` (undefined when omitted) when
 * it rejects with an error proving its path absent ({@link isAbsentPathError}:
 * ENOENT or ENOTDIR); every other rejection, such as EACCES or EIO, propagates
 * unchanged.
 */
function unlessAbsent<T, F = undefined>(work: Promise<T>, fallback?: F): Promise<T | F> {
  return work.catch((error: unknown) => {
    if (!isAbsentPathError(error)) {
      throw error
    }
    return fallback as F
  })
}

/**
 * Open flags for reading an untrusted host file: a symbolic link is refused and a FIFO cannot block.
 */
const BOUNDED_READ_FLAGS = constants.O_RDONLY + constants.O_NOFOLLOW + constants.O_NONBLOCK

/**
 * Reads from the start of `handle` until the buffer is full or the file ends. A single read may return
 * fewer bytes than asked for without being the end, so one short read never truncates the file.
 */
function readToLimit(handle: Pick<FileHandle, "read">, buffer: Buffer): Promise<number> {
  let filled = 0
  return repeatSequentially(async () => {
    if (filled >= buffer.length) {
      return filled
    }
    const { bytesRead } = await handle.read(buffer, filled, buffer.length - filled, filled)
    if (bytesRead === 0) {
      return filled
    }
    filled += bytesRead
    return REPEAT
  })
}

/**
 * Reads a host state file of at most `maxBytes` bytes: undefined when the file is missing (ENOENT, per
 * {@link unlessMissing}), and a refusal when the path is not a regular file or holds more than the
 * bound. Any other open or read failure propagates, and a symbolic link is never followed.
 */
async function readBoundedStateBytes(path: string, maxBytes: number): Promise<Buffer | undefined> {
  const handle = await unlessMissing(open(path, BOUNDED_READ_FLAGS))
  if (handle === undefined) {
    return undefined
  }
  let bytes: Buffer
  try {
    if (!(await handle.stat()).isFile()) {
      throw new Error(asRefusal(`${path} is not a regular file`))
    }
    const buffer = Buffer.alloc(maxBytes + 1)
    const bytesRead = await readToLimit(handle, buffer)
    if (bytesRead > maxBytes) {
      throw new Error(asRefusal(`${path} exceeds ${maxBytes} bytes`))
    }
    bytes = buffer.subarray(0, bytesRead)
  } catch (error) {
    return failAfterCleanup(error, [() => handle.close()], `reading ${path}`)
  }
  await handle.close()
  return bytes
}

/**
 * {@link readBoundedStateBytes} decoded as UTF-8 text, with the same missing, refusal and bound behavior.
 */
async function readBoundedStateFile(path: string, maxBytes: number): Promise<string | undefined> {
  const bytes = await readBoundedStateBytes(path, maxBytes)
  return bytes?.toString("utf8")
}

/** Symbolic links followed in one canonicalization before it fails closed (a dangling chain). */
const MAX_SYMLINK_HOPS = 40

/** One position of a canonical walk: the path to resolve, the segments still appended to it, and the links spent. */
interface WalkStep {
  readonly path: string
  readonly missing: readonly string[]
  readonly hops: number
}

/** The walk's first position: the path itself, with no segments appended and no link followed. */
function startWalk(path: string): WalkStep {
  return { path, missing: [], hops: 0 }
}

/** Whether a failure to resolve the step's path lets the walk move up past it: only an absent path with a parent. */
function walksPast(step: WalkStep, error: unknown): boolean {
  return isAbsentPathError(error) && dirname(step.path) !== step.path
}

/**
 * The position after the step's path proved absent. A symbolic link is followed to its target, which
 * may lie outside the checkout, within the hop bound; any other segment moves to its parent.
 * @throws {Error} An `ELOOP` error once the link chain exceeds {@link MAX_SYMLINK_HOPS}.
 */
function stepPastAbsent(step: WalkStep, symlinkTarget: string | undefined): WalkStep {
  const { path, missing, hops } = step
  if (symlinkTarget === undefined) {
    return { path: dirname(path), missing: [basename(path), ...missing], hops }
  }
  if (hops >= MAX_SYMLINK_HOPS) {
    throw symlinkChainError(path)
  }
  return { path: resolve(dirname(path), symlinkTarget), missing, hops: hops + 1 }
}

/**
 * The canonical form of a path that may not exist: its deepest existing ancestor resolved through
 * links, with the missing segments appended, so a link inside a checkout cannot smuggle a write out
 * of it. A dangling link is followed to its target, which may lie outside the checkout. Only an
 * absent path walks upward; every other failure propagates. {@link canonicalPath} is the same
 * resolution on the event loop's async APIs, sharing its classification with this walk.
 * @throws {Error} The failure of a non-absent path, or an `ELOOP` error once the chain exceeds
 * {@link MAX_SYMLINK_HOPS}.
 */
function canonicalPathSync(path: string): string {
  let step = startWalk(path)
  for (;;) {
    try {
      return join(realpathSync(step.path), ...step.missing)
    } catch (error) {
      if (!walksPast(step, error)) {
        throw error
      }
      const link = lstatSyncIfPresent(step.path)
      let target: string | undefined
      if (link?.isSymbolicLink()) {
        target = readlinkSync(step.path)
      }
      step = stepPastAbsent(step, target)
    }
  }
}

/**
 * {@link canonicalPathSync} as a promise: the same resolution and the same rejections, run on the
 * async filesystem APIs so the event loop is never blocked by a walk.
 */
function canonicalPath(path: string): Promise<string> {
  let step = startWalk(path)
  return repeatSequentially(async () => {
    try {
      return join(await realpath(step.path), ...step.missing)
    } catch (error) {
      if (!walksPast(step, error)) {
        throw error
      }
      const link = await lstatIfPresent(step.path)
      let target: string | undefined
      if (link?.isSymbolicLink()) {
        target = await readlink(step.path)
      }
      step = stepPastAbsent(step, target)
      return REPEAT
    }
  })
}

/**
 * {@link canonicalPath} of each path that can be resolved. A path that cannot (an unreadable directory on
 * its way) is dropped, so a caller testing containment in these trees admits nothing through it.
 */
async function resolvableCanonicalPaths(paths: readonly string[]): Promise<string[]> {
  const settled = await Promise.allSettled(paths.map((path) => canonicalPath(path)))
  const resolved: string[] = []
  for (const result of settled) {
    if (result.status === "fulfilled") {
      resolved.push(result.value)
    }
  }
  return resolved
}

function symlinkChainError(path: string): Error {
  return Object.assign(
    new Error(`${path} is a symbolic link chain longer than ${MAX_SYMLINK_HOPS}`),
    {
      code: "ELOOP",
    },
  )
}

function lstatSyncIfPresent(path: string): Stats | undefined {
  try {
    return lstatSync(path)
  } catch (error) {
    if (isAbsentPathError(error)) {
      return undefined
    }
    throw error
  }
}

/**
 * Status of `path` without following a final link, or undefined only when an
 * error proves it absent (`ENOENT`, or `ENOTDIR` for a non-directory parent
 * component); every other failure, such as `EACCES` or `EIO`, is rethrown.
 */
function lstatIfPresent(path: string): Promise<Stats | undefined> {
  return unlessAbsent(lstat(path))
}

/**
 * True when the path exists. Only a provably missing path counts as absent, so
 * ownership, recovery and instruction-discovery decisions never take the
 * "absent" branch on an unreadable path.
 * @throws {Error} Any other stat failure, such as EACCES or EIO.
 */
function pathPresent(path: string): Promise<boolean> {
  return unlessAbsent(
    stat(path).then(() => true),
    false,
  )
}

/**
 * Replace `path` with `text` atomically: readers see the old content or the new
 * content, never a partial write. The text goes to a uniquely named sibling
 * temporary file that is renamed over `path`. A given `options.mode` is used as
 * the creation mode, so the temporary file is never more open than requested,
 * and is then applied exactly with chmod, because a creation mode is narrowed
 * by the process umask. With `options.durable`, the temporary file is created
 * exclusively and flushed to storage before the rename, and the parent
 * directory entry is flushed after it, so a crash or power loss leaves either
 * the complete previous or the complete new content. A failed write, chmod,
 * flush or rename removes the temporary file before rethrowing; a successful
 * rename leaves nothing to clean up.
 * @throws {Error} The write, chmod, flush or rename failure, or a directory
 * flush failure other than an unsupported-platform code.
 */
async function writeFileAtomic(
  path: string,
  text: string,
  options: { mode?: number; durable?: boolean } = {},
): Promise<void> {
  const temporary = `${path}.${randomUUID()}.tmp`
  const { mode, durable = false } = options
  try {
    if (durable) {
      await writeFlushed(temporary, text, mode)
    } else {
      let choice: Partial<{ mode: number }>
      if (mode === undefined) {
        choice = {}
      } else {
        choice = { mode }
      }
      await writeFile(temporary, text, choice)
      if (mode !== undefined) {
        await chmod(temporary, mode)
      }
    }
    await rename(temporary, path)
  } catch (error) {
    await rm(temporary, { force: true })
    throw error
  }
  if (durable) {
    await syncDirectory(dirname(path))
  }
}

/** Create `path` exclusively, write `text`, apply an exact `mode` and flush data and metadata. */
async function writeFlushed(path: string, text: string, mode: number | undefined): Promise<void> {
  const handle = await open(path, "wx", mode)
  try {
    await handle.writeFile(text)
    if (mode !== undefined) {
      await handle.chmod(mode)
    }
    await handle.sync()
  } finally {
    await handle.close()
  }
}

/**
 * Flush a directory entry so a completed rename survives power loss; platforms
 * and filesystems that cannot sync directories are tolerated.
 * @throws {Error} Any open or sync failure other than an unsupported-platform code.
 */
async function syncDirectory(dir: string): Promise<void> {
  let handle: FileHandle | undefined
  try {
    handle = await open(dir, "r")
    await handle.sync()
  } catch (error) {
    if (!UNSUPPORTED_DIRECTORY_SYNC_CODES.has(String((error as NodeJS.ErrnoException).code))) {
      throw error
    }
  } finally {
    await handle?.close()
  }
}

export {
  BOUNDED_READ_FLAGS,
  canonicalPath,
  canonicalPathSync,
  isAbsentPathError,
  isMissingFileError,
  lstatIfPresent,
  MAX_SYMLINK_HOPS,
  PRIVATE_DIRECTORY_MODE,
  PRIVATE_FILE_MODE,
  pathPresent,
  readBoundedStateBytes,
  readBoundedStateFile,
  readToLimit,
  resolvableCanonicalPaths,
  unlessAbsent,
  unlessMissing,
  writeFileAtomic,
}

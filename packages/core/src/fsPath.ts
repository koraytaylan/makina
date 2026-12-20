import { randomUUID } from "node:crypto"
import { type BigIntStats, lstatSync, type Stats } from "node:fs"
import { chmod, type FileHandle, lstat, open, rename, rm, stat, writeFile } from "node:fs/promises"
import { dirname } from "node:path"

/** Owner read/write only, for host state that other local users must not read. */
const PRIVATE_FILE_MODE = 0o600

/** Owner-only directory access, for host state directories other local users must not list. */
const PRIVATE_DIRECTORY_MODE = 0o700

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

/** Directory fsync is unsupported on some platforms and filesystems; durability then rests on rename. */
const UNSUPPORTED_DIRECTORY_SYNC_CODES: ReadonlySet<string> = new Set([
  "EINVAL",
  "ENOTSUP",
  "EISDIR",
])

interface ReplacementOptions {
  durable?: boolean
  /** Recheck the destination after preparing the replacement. Throw to discard the temporary file. */
  beforeRename?: () => Promise<void>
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
  options: ReplacementOptions & { mode?: number } = {},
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
    if (options.beforeRename) {
      await options.beforeRename()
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

/**
 * One past the largest permission value (including setuid/setgid/sticky): the
 * remainder of a stat mode by it is the permission part a rewrite keeps.
 */
const PERMISSION_MODULUS = 0o1_0000

/**
 * {@link writeFileAtomic} that keeps an existing file's exact permission and special bits, so the
 * replacement is never more open than the file it replaces; a new file gets the default creation mode.
 */
async function writeFileKeepingMode(
  path: string,
  text: string,
  options: ReplacementOptions = {},
): Promise<void> {
  const mode = await unlessMissing(stat(path).then((info) => info.mode % PERMISSION_MODULUS))
  await writeFileAtomic(path, text, { ...options, mode })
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

/** Device and file identity plus size and both change timestamps for display and identity caches. */
function statSignature(st: BigIntStats): string {
  return `${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`
}

const RACY_CLEAN_WINDOW_MS = 50

/** A fresh signature outside the racy timestamp window; the actual read reports file errors. */
async function cacheableSignature(
  path: string,
  kind: "file" | "directory" = "file",
  maxBytes = Number.MAX_SAFE_INTEGER,
): Promise<string | undefined> {
  try {
    const st = await lstat(path, { bigint: true })
    const expected = (kind === "file" && st.isFile()) || (kind === "directory" && st.isDirectory())
    if (
      expected &&
      st.size <= maxBytes &&
      Date.now() - Number(st.mtimeMs) >= RACY_CLEAN_WINDOW_MS
    ) {
      return statSignature(st)
    }
  } catch {
    // A failed probe never authorizes a cache hit or replaces the loader's outcome.
  }
}

export {
  cacheableSignature,
  isAbsentPathError,
  isMissingFileError,
  lstatIfPresent,
  lstatSyncIfPresent,
  PERMISSION_MODULUS,
  PRIVATE_DIRECTORY_MODE,
  PRIVATE_FILE_MODE,
  pathPresent,
  statSignature,
  unlessAbsent,
  unlessMissing,
  writeFileAtomic,
  writeFileKeepingMode,
}

import { randomUUID } from "node:crypto"
import { chmod, rename, rm, stat, writeFile } from "node:fs/promises"

/** Stat error codes that prove a path is absent: it, or a parent position, does not exist as a directory. */
const ABSENT_PATH_CODES: ReadonlySet<string> = new Set(["ENOENT", "ENOTDIR"])

/**
 * Whether a filesystem error proves its path absent (ENOENT or ENOTDIR). Any
 * other failure, such as EACCES or EIO, is not proof of absence, so callers
 * that treat absence as a benign state fail closed on it.
 */
export function isAbsentPathError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code
  return code !== undefined && ABSENT_PATH_CODES.has(code)
}

/**
 * True when the path exists. Only a provably missing path counts as absent, so
 * ownership, recovery and instruction-discovery decisions never take the
 * "absent" branch on an unreadable path.
 * @throws {Error} Any other stat failure, such as EACCES or EIO.
 */
export async function pathPresent(path: string): Promise<boolean> {
  try {
    await stat(path)
    return true
  } catch (error) {
    if (isAbsentPathError(error)) return false
    throw error
  }
}

/**
 * Replace `path` with `text` atomically: readers see the old content or the new
 * content, never a partial write. The text goes to a uniquely named sibling
 * temporary file that is renamed over `path`. A given `options.mode` is used as
 * the creation mode, so the temporary file is never more open than requested,
 * and is then applied exactly with chmod, because a creation mode is narrowed
 * by the process umask. A failed write, chmod or rename removes the temporary
 * file before rethrowing; a successful rename leaves nothing to clean up.
 * @throws {Error} The write, chmod or rename failure.
 */
export async function writeFileAtomic(
  path: string,
  text: string,
  options: { mode?: number } = {},
): Promise<void> {
  const temporary = `${path}.${randomUUID()}.tmp`
  const { mode } = options
  try {
    await writeFile(temporary, text, mode === undefined ? {} : { mode })
    if (mode !== undefined) await chmod(temporary, mode)
    await rename(temporary, path)
  } catch (error) {
    await rm(temporary, { force: true })
    throw error
  }
}

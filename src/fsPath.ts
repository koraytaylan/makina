import { stat } from "node:fs/promises"

/** Stat error codes that prove a path is absent: it, or a parent position, does not exist as a directory. */
const ABSENT_PATH_CODES: ReadonlySet<string> = new Set(["ENOENT", "ENOTDIR"])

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
    const code = (error as NodeJS.ErrnoException).code
    if (code !== undefined && ABSENT_PATH_CODES.has(code)) return false
    throw error
  }
}

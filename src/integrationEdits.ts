import { createHash } from "node:crypto"
import { lstat, readFile, readlink } from "node:fs/promises"
import { join } from "node:path"
import { gitOk } from "./git.ts"

/** Every approved plan document lives here; roles never write it during execution. */
export const PLAN_RECORDS_ROOT = "docs/plans"

/** Pin unaccepted integration edits, including index state, binary files, modes and untracked files. */
export async function integrationEditsSnapshot(directory: string): Promise<string> {
  const protectedChanges = await gitOk(directory, [
    "status",
    "--porcelain",
    "--untracked-files=all",
    "--",
    PLAN_RECORDS_ROOT,
  ])
  if (protectedChanges.trim())
    throw new Error("refused: interrupted integration edits change protected plan records")
  return integrationEditsFingerprint(directory)
}

/**
 * Fingerprint every dirty byte without judging ownership. Read-only admission
 * uses it to pin an overlay that may still contain a lost fixer's unauthorized
 * plan-record edit; the host discards those records under its run lock before
 * preserving the implementation remainder.
 */
export async function integrationEditsFingerprint(directory: string): Promise<string> {
  const hash = createHash("sha256")
  const streams = await Promise.all(
    [
      ["status", "--porcelain", "--untracked-files=all", "-z"],
      ["diff", "--no-color", "--no-ext-diff", "--no-textconv", "--binary", "HEAD"],
      ["diff", "--no-color", "--no-ext-diff", "--no-textconv", "--binary", "--cached", "HEAD"],
    ].map((args) => gitOk(directory, args)),
  )
  for (const text of streams) {
    // Each stream is framed so staged/unstaged state cannot collide.
    hash.update(`${Buffer.byteLength(text)}:`).update(text)
  }
  const paths = (await gitOk(directory, ["ls-files", "--others", "--exclude-standard", "-z"]))
    .split("\0")
    .filter(Boolean)
    .sort()
  await paths.reduce(async (previous, path) => {
    await previous
    const file = join(directory, path)
    const info = await lstat(file)
    if (!(info.isFile() || info.isSymbolicLink()))
      throw new Error(`refused: unsupported interrupted integration file: ${path}`)
    const content = info.isSymbolicLink() ? Buffer.from(await readlink(file)) : await readFile(file)
    hash.update(JSON.stringify([path, info.mode, content.length])).update(content)
  }, Promise.resolve())
  return hash.digest("hex")
}

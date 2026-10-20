import { createHash } from "node:crypto"
import { lstat, readFile, readlink } from "node:fs/promises"
import { join } from "node:path"
import { gitOk } from "./git.ts"

/** Every approved plan document lives here; roles never write it during execution. */
export const PLAN_RECORDS_ROOT = "docs/plans"

/**
 * A byte-exact `git diff` that never runs user-configured external diff or
 * textconv tools and never emits color, so host fingerprints stay stable.
 */
export const PLAIN_BINARY_DIFF = [
  "diff",
  "--no-color",
  "--no-ext-diff",
  "--no-textconv",
  "--binary",
] as const

/** One checkout path's on-disk identity, read without following symlinks. */
export type CheckoutEntry =
  | { kind: "missing" }
  | { kind: "unsupported"; mode: number }
  | { kind: "content"; mode: number; content: Buffer }

/**
 * Read a checkout path for fingerprinting: a regular file's bytes, a symlink's
 * target text, `missing` when absent, or `unsupported` for any other type
 * (directories such as untracked nested repositories, FIFOs, sockets, devices).
 * @throws {Error} For filesystem errors other than a missing path.
 */
export async function readCheckoutEntry(file: string): Promise<CheckoutEntry> {
  const info = await lstat(file).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error
  })
  if (!info) return { kind: "missing" }
  if (!(info.isFile() || info.isSymbolicLink())) return { kind: "unsupported", mode: info.mode }
  const content = info.isSymbolicLink() ? Buffer.from(await readlink(file)) : await readFile(file)
  return { kind: "content", mode: info.mode, content }
}

/** Whether a checkout has any staged, unstaged or untracked change under the plan records. */
export async function protectedPlanRecordsDirty(directory: string): Promise<boolean> {
  const status = await gitOk(directory, [
    "status",
    "--porcelain",
    "--untracked-files=all",
    "--",
    PLAN_RECORDS_ROOT,
  ])
  return status.trim() !== ""
}

/** Pin unaccepted integration edits, including index state, binary files, modes and untracked files. */
export async function integrationEditsSnapshot(directory: string): Promise<string> {
  if (await protectedPlanRecordsDirty(directory))
    throw new Error("refused: interrupted integration edits change protected plan records")
  return integrationEditsFingerprint(directory)
}

/**
 * Fingerprint every dirty byte without judging ownership. Read-only admission
 * uses it to pin an overlay that may still contain a lost fixer's unauthorized
 * plan-record edit; the host discards those records under its run lock before
 * preserving the implementation remainder.
 * @throws {Error} When an untracked entry is not a regular file or symlink, or vanishes mid-read.
 */
export async function integrationEditsFingerprint(directory: string): Promise<string> {
  const hash = createHash("sha256")
  const streams = await Promise.all(
    [
      ["status", "--porcelain", "--untracked-files=all", "-z"],
      [...PLAIN_BINARY_DIFF, "HEAD"],
      [...PLAIN_BINARY_DIFF, "--cached", "HEAD"],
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
    const entry = await readCheckoutEntry(join(directory, path))
    if (entry.kind === "missing")
      throw new Error(`refused: interrupted integration file disappeared while pinning: ${path}`)
    if (entry.kind === "unsupported")
      throw new Error(`refused: unsupported interrupted integration file: ${path}`)
    hash.update(JSON.stringify([path, entry.mode, entry.content.length])).update(entry.content)
  }, Promise.resolve())
  return hash.digest("hex")
}

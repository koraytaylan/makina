import { createHash } from "node:crypto"
import { DIRTY_STREAMS, frameRecord, snapshotEntry } from "./checkoutSnapshot.ts"
import { gitOk } from "./git.ts"
import { PLAN_RECORDS_ROOT } from "./planPaths.ts"
import { forEachSequentially } from "./sequential.ts"

/**
 * Porcelain status of every staged, unstaged, untracked or ignored path under
 * `relPath`. Ignored paths are listed too, so a self-ignoring nested
 * `.gitignore` cannot hide a forged record such as AUTHORIZATION.md from a
 * dirty check; plan records never hold legitimate ignored output.
 */
export function planRecordsStatus(directory: string, relPath: string): Promise<string> {
  return gitOk(directory, [
    "status",
    "--porcelain",
    "--untracked-files=all",
    "--ignored=matching",
    "--",
    relPath,
  ])
}

/** Whether a checkout has any staged, unstaged, untracked or ignored change under the plan records. */
export async function protectedPlanRecordsDirty(directory: string): Promise<boolean> {
  return (await planRecordsStatus(directory, PLAN_RECORDS_ROOT)).trim() !== ""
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
 * @throws {Error} When an untracked entry is not a regular file or symlink, or vanishes or is
 *   swapped for a link while being read.
 */
export async function integrationEditsFingerprint(directory: string): Promise<string> {
  const hash = createHash("sha256")
  const streams = await Promise.all(
    [
      // HEAD first: relative diffs alone cannot tell a moved HEAD from unchanged edits.
      ["rev-parse", "--verify", "HEAD"],
      ...DIRTY_STREAMS,
    ].map((args) => gitOk(directory, args)),
  )
  // Each stream is length-framed so HEAD, staged and unstaged state cannot collide.
  for (const text of streams) frameRecord(hash, text)
  const paths = (await gitOk(directory, ["ls-files", "--others", "--exclude-standard", "-z"]))
    .split("\0")
    .filter(Boolean)
    .sort()
  frameRecord(hash, String(paths.length))
  await forEachSequentially(paths, async (path) => {
    // Never follows links or blocks on a FIFO, and streams file bytes with bounded memory.
    const entry = await snapshotEntry(directory, path)
    if (entry.kind === "missing")
      throw new Error(`refused: interrupted integration file disappeared while pinning: ${path}`)
    if (entry.kind === "directory" || entry.kind === "special")
      throw new Error(`refused: unsupported interrupted integration file: ${path}`)
    frameRecord(hash, JSON.stringify(entry))
  })
  return hash.digest("hex")
}

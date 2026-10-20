import { createHash } from "node:crypto"
import { frameRecord, SNAPSHOT_DIFF, snapshotEntry } from "./checkoutSnapshot.ts"
import { gitOk } from "./git.ts"
import { PLAN_RECORDS_ROOT } from "./planPaths.ts"
import { forEachSequentially } from "./sequential.ts"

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
 * @throws {Error} When an untracked entry is not a regular file or symlink, or vanishes or is
 *   swapped for a link while being read.
 */
export async function integrationEditsFingerprint(directory: string): Promise<string> {
  const hash = createHash("sha256")
  const streams = await Promise.all(
    [
      // HEAD first: relative diffs alone cannot tell a moved HEAD from unchanged edits.
      ["rev-parse", "--verify", "HEAD"],
      ["status", "--porcelain", "--untracked-files=all", "-z"],
      [...SNAPSHOT_DIFF, "HEAD"],
      [...SNAPSHOT_DIFF, "--cached", "HEAD"],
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

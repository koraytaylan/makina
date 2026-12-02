import { createHash } from "node:crypto"
import { DIRTY_STREAMS, frameUntrackedEntries } from "./checkoutSnapshot.ts"
import { gitOk, LITERAL_PATHSPECS } from "./git.ts"
import { porcelainPaths } from "./gitStatus.ts"
import { PLAN_RECORDS_ROOT } from "./planPaths.ts"
import { frameRecord } from "./snapshotEntries.ts"

/** Status flags that list every staged, unstaged, untracked and ignored path without rename folding. */
const RECORD_STATUS_FLAGS = [
  "--porcelain=v1",
  "-z",
  "--untracked-files=all",
  "--ignored=matching",
  "--no-renames",
]

/**
 * Every staged, unstaged, untracked or ignored path under any of the literal
 * `relPaths`. Explicit flags keep status.showUntrackedFiles or rename
 * detection from hiding a change, and ignored paths are listed so a self-ignoring
 * nested `.gitignore` cannot hide a forged record such as AUTHORIZATION.md;
 * plan records never hold legitimate ignored output.
 */
export async function dirtyPlanRecordPaths(
  directory: string,
  ...relPaths: string[]
): Promise<string[]> {
  const listing = await gitOk(directory, [
    LITERAL_PATHSPECS,
    "status",
    ...RECORD_STATUS_FLAGS,
    "--",
    ...relPaths,
  ])
  return porcelainPaths(listing)
}

/** Whether any path under any of the literal `relPaths` is dirty ({@link dirtyPlanRecordPaths}). */
export async function planRecordsDirty(directory: string, ...relPaths: string[]): Promise<boolean> {
  return (await dirtyPlanRecordPaths(directory, ...relPaths)).length > 0
}

/** Whether a checkout has any staged, unstaged, untracked or ignored change under the plan records. */
export function protectedPlanRecordsDirty(directory: string): Promise<boolean> {
  return planRecordsDirty(directory, PLAN_RECORDS_ROOT)
}

/** Pin unaccepted integration edits, including index state, binary files, modes and untracked files. */
export async function integrationEditsSnapshot(directory: string): Promise<string> {
  if (await protectedPlanRecordsDirty(directory)) {
    throw new Error("refused: interrupted integration edits change protected plan records")
  }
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
  for (const text of streams) {
    frameRecord(hash, text)
  }
  await frameUntrackedEntries(hash, directory, (path, entry) => {
    if (entry.kind === "missing") {
      throw new Error(`refused: interrupted integration file disappeared while pinning: ${path}`)
    }
    if (entry.kind === "directory" || entry.kind === "special") {
      throw new Error(`refused: unsupported interrupted integration file: ${path}`)
    }
  })
  return hash.digest("hex")
}

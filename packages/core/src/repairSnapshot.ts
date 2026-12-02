/** The host repair snapshot: one length-framed hash of everything a read-only reviewer could change. */
import { createHash, type Hash } from "node:crypto"
import { realpath } from "node:fs/promises"
import { frameRepository } from "./checkoutSnapshot.ts"
import { CHECKPOINT_FILE, factoryDir, factoryStateSlugs } from "./checkpoint.ts"
import { compareCodeUnits } from "./compare.ts"
import { errorMessage } from "./errorMessage.ts"
import { gitOk } from "./git.ts"
import { FACTORY_STATE_PATH, LOCAL_FACTORY_SETTINGS } from "./gitStatus.ts"
import {
  listWorktrees,
  parseWorktreeListing,
  parseWorktreeRecord,
  WORKTREE_RECORD_SEPARATOR,
} from "./gitWorktree.ts"
import { HostSnapshotError } from "./hostSnapshotError.ts"
import { planDirectoryPattern } from "./patterns.ts"
import { PLAN_RECORDS_ROOT, relativeInside } from "./planPaths.ts"
import { forEachSequentially } from "./sequential.ts"
import { sharedControlDigest } from "./sharedGitState.ts"
import { frameRecord, snapshotEntry } from "./snapshotEntries.ts"

/** Take a host repair snapshot, attributing any failure to the host rather than a role. */
async function hostRepairSnapshot(root: string): Promise<string> {
  try {
    return await repairSnapshot(root)
  } catch (error) {
    throw new HostSnapshotError(errorMessage(error), { cause: error })
  }
}

/**
 * Hash everything a read-only reviewer could change to influence host verification:
 * every ref, the live (non-prunable) worktree registry, the shared Git control state
 * of the common directory (config, hooks, info including exclude rules, object
 * alternates and the shallow boundary, which a shell-capable reviewer could
 * alter to change later host Git operations or hide untracked files), the root
 * and every owned factory checkout
 * (HEAD, branch, index, working tree and untracked bytes, recursing into
 * untracked nested repositories via {@link frameRepository}), plan records,
 * factory settings and every saved run checkpoint. Every git stream and entry is length-framed into
 * one running hash in sorted order, diffs never run configured diff programs,
 * and a missing protected record is framed as missing rather than refused.
 */
async function repairSnapshot(root: string): Promise<string> {
  const hash = createHash("sha256")
  const [refs, worktrees, control] = await Promise.all([
    gitOk(root, ["for-each-ref", "--format=%(refname) %(objectname)"]),
    listWorktrees(root),
    sharedControlDigest(root),
  ])
  // Host proofs prune stale registrations repository-wide, so only live ones are framed;
  // deleting a live checkout still changes this listing because it becomes prunable.
  const live = liveWorktreeListing(worktrees)
  for (const stream of [refs, live, control]) {
    frameRecord(hash, stream)
  }
  // frameRepository frames HEAD itself and fails closed when the root has none.
  await frameRepository(hash, root)
  const owned = await ownedWorktrees(root, live)
  frameRecord(hash, String(owned.length))
  // One running hash: owned checkouts and records are framed strictly in sorted order.
  await forEachSequentially(owned, async (path) => {
    frameRecord(hash, path)
    if ((await snapshotEntry(path, "")).kind === "missing") {
      frameRecord(hash, "missing")
    } else {
      await frameRepository(hash, path)
    }
  })
  const records = await protectedRecordPaths(root)
  frameRecord(hash, String(records.length))
  await framePaths(hash, root, records)
  return hash.digest("hex")
}

/**
 * The porcelain worktree listing without prunable records, which any
 * `git worktree prune` (including the host's own disposable-checkout cleanup)
 * may remove at any moment. A locked registration is never prunable and stays.
 */
function liveWorktreeListing(listing: string): string {
  return listing
    .split(WORKTREE_RECORD_SEPARATOR)
    .filter((record) => !parseWorktreeRecord(record)?.prunable)
    .join(WORKTREE_RECORD_SEPARATOR)
}

/**
 * Live registered worktrees inside the factory state directory; a locked
 * registration whose directory vanished is still listed and framed as missing.
 */
async function ownedWorktrees(root: string, listing: string): Promise<string[]> {
  const factories = [factoryDir(root), factoryDir(await realpath(root))]
  return parseWorktreeListing(listing)
    .map((record) => record.path)
    .filter((path) => factories.some((factory) => relativeInside(factory, path) !== undefined))
    .sort(compareCodeUnits)
}

/** Frame each entry in the given order; a vanished record is framed as missing, not refused. */
async function framePaths(hash: Hash, root: string, paths: string[]): Promise<void> {
  await forEachSequentially(paths, async (path) => {
    frameRecord(hash, JSON.stringify(await snapshotEntry(root, path)))
  })
}

/**
 * Plan records (tracked, untracked and ignored, so a self-ignoring `.gitignore`
 * cannot hide a forged record), factory settings and every saved checkpoint, sorted.
 */
async function protectedRecordPaths(root: string): Promise<string[]> {
  const listings = await Promise.all(
    [
      ["--cached", "--others", "--exclude-standard"],
      ["--others", "--ignored", "--exclude-standard"],
    ].map((selection) => gitOk(root, ["ls-files", "-z", ...selection, "--", PLAN_RECORDS_ROOT])),
  )
  const paths = [...new Set(listings.flatMap((listing) => listing.split("\0")).filter(Boolean))]
  const recordPrefix = `${PLAN_RECORDS_ROOT}/`
  const slugs = new Set([
    ...paths
      .filter((path) => path.startsWith(recordPrefix))
      .map((path) => path.slice(recordPrefix.length).split("/")[0])
      .filter((slug): slug is string => slug !== undefined && planDirectoryPattern.test(slug)),
    ...(await factoryStateSlugs(root)),
  ])
  return [
    ...paths.sort(compareCodeUnits),
    LOCAL_FACTORY_SETTINGS,
    ...[...slugs]
      .sort(compareCodeUnits)
      .map((slug) => `${FACTORY_STATE_PATH}/${slug}/${CHECKPOINT_FILE}`),
  ]
}

export { hostRepairSnapshot, repairSnapshot }

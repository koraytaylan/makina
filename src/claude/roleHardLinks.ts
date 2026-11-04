/**
 * The hard-link check of a Claude Code factory role's start. Bubblewrap masks protected state by path, so a role
 * cannot name protected state, but a name for a file of protected state that already exists outside the masks (a
 * hard link made before the role started, in the checkout or in any writable tree) reaches the same inode, and a
 * read or write through it changes or shows the state. So the start checks two things by device and inode, before
 * any state is written:
 * - a file of the checkout with more than one link that shares its inode with a protected entry under another name
 *   is refused, since that name is the checkout's own second name for protected state;
 * - a file of protected state (the state trees the role is masked from, not the plugin's code) whose link count is
 *   higher than the names the check can see (every entry of the checkout and of the protected trees) has a name
 *   elsewhere, which could reach the state, so it is refused. The count is exact: a state file linked to another
 *   state file, both inside the walked trees, is accounted for and starts.
 * Symbolic links are entries that are not followed, and directories are walked by their own names.
 */

import type { BigIntStats } from "node:fs"
import { lstat, readdir } from "node:fs/promises"
import { join } from "node:path"
import { asRefusal, errorMessage } from "../errorMessage.ts"
import { unlessMissing } from "../fsPath.ts"
import { mapBounded } from "../sequential.ts"

/** One non-directory entry of a walked tree: its path and its stats, taken without following a link. */
interface WalkedEntry {
  readonly path: string
  readonly stats: BigIntStats
}

/** The most entries one walk stats at once, so a large tree never opens a flood of concurrent reads. */
const MAX_CONCURRENT_STATS = 32

/**
 * Every non-directory entry at or under `path`, judged by its own name. A directory is walked, a symbolic link is
 * an entry and is not followed, and a path that vanishes during the walk is skipped. An unreadable directory
 * throws, so the caller refuses the start rather than judging a tree it could not see.
 */
async function entriesAt(path: string): Promise<WalkedEntry[]> {
  const stats = await unlessMissing(lstat(path, { bigint: true }))
  if (stats === undefined) {
    return []
  }
  if (!stats.isDirectory()) {
    return [{ path, stats }]
  }
  const names = await unlessMissing(readdir(path), [] as string[])
  const below = await mapBounded(names, MAX_CONCURRENT_STATS, (name) => entriesAt(join(path, name)))
  return below.flat()
}

/** Each walked name once: a path reached by two of the walked trees is one name, not two. */
function uniqueByPath(entries: readonly WalkedEntry[]): WalkedEntry[] {
  return [...new Map(entries.map((entry) => [entry.path, entry])).values()]
}

/** Every entry of each tree in `trees`, each name once. */
async function entriesUnder(trees: readonly string[]): Promise<WalkedEntry[]> {
  const walked = await Promise.all(trees.map((tree) => entriesAt(tree)))
  return uniqueByPath(walked.flat())
}

/** The device and inode that identify one file, so two names for one file share a key. */
function inodeKey(stats: BigIntStats): string {
  return `${stats.dev}:${stats.ino}`
}

/** The refusal for a checkout file that is a second name for a file of protected state, or undefined when none is. */
function checkoutLinkRefusal(
  checkoutEntries: readonly WalkedEntry[],
  protectedEntries: readonly WalkedEntry[],
): string | undefined {
  const linked = checkoutEntries.filter((entry) => entry.stats.nlink > 1n)
  if (linked.length === 0) {
    return undefined
  }
  const namesByInode = new Map<string, string[]>()
  for (const { path, stats } of linked) {
    const key = inodeKey(stats)
    namesByInode.set(key, [...(namesByInode.get(key) ?? []), path])
  }
  for (const { path, stats } of protectedEntries) {
    const names = namesByInode.get(inodeKey(stats))
    if (names !== undefined && !names.includes(path)) {
      return asRefusal(
        `${names[0]} and ${path} are two names for one file, and ${path} holds role state, so the role does not start; replace the checkout name with a copy`,
      )
    }
  }
  return undefined
}

/**
 * The refusal for a file of protected state with a name the check cannot see: its link count exceeds the names the
 * checkout and the protected trees hold for its inode. Such a name lies outside everything walked, in a writable
 * tree the role's shell can reach, so the start is refused.
 */
function stateLinkRefusal(
  visible: readonly WalkedEntry[],
  stateEntries: readonly WalkedEntry[],
): string | undefined {
  const namesSeen = new Map<string, number>()
  for (const { stats } of visible) {
    const key = inodeKey(stats)
    namesSeen.set(key, (namesSeen.get(key) ?? 0) + 1)
  }
  for (const { path, stats } of stateEntries) {
    if (stats.nlink > 1n && BigInt(namesSeen.get(inodeKey(stats)) ?? 0) < stats.nlink) {
      return asRefusal(
        `${path} holds role state and has ${stats.nlink} names, but the check can see only ${namesSeen.get(inodeKey(stats)) ?? 0} of them, so another name outside the checkout and protected state could reach it; the role does not start; remove the extra name`,
      )
    }
  }
  return undefined
}

/**
 * The refusal the start gets, or undefined when the checkout and the protected state hold no second name a role could
 * reach. `checkout` is the role's canonical checkout, `protectedPaths` the canonical protected trees the role is masked
 * from, and `stateTrees` the subset of them that holds role state (the rest, such as the plugin's code, are checked
 * only for names inside the checkout). Nothing is written, so a refused role leaves no state behind.
 */
async function linkRefusal(
  checkout: string,
  protectedPaths: readonly string[],
  stateTrees: readonly string[],
): Promise<string | undefined> {
  const others = protectedPaths.filter((path) => !stateTrees.includes(path))
  const [checkoutEntries, stateEntries, otherEntries] = await Promise.all([
    entriesAt(checkout),
    entriesUnder(stateTrees),
    entriesUnder(others),
  ])
  const protectedEntries = uniqueByPath([...stateEntries, ...otherEntries])
  const checkoutRefusal = checkoutLinkRefusal(checkoutEntries, protectedEntries)
  if (checkoutRefusal !== undefined) {
    return checkoutRefusal
  }
  return stateLinkRefusal(uniqueByPath([...checkoutEntries, ...protectedEntries]), stateEntries)
}

/**
 * The refusal for a checkout that holds a second name for a file of protected state, or for protected state that
 * has a name outside the checkout and the protected trees, or undefined when neither is so. See {@link linkRefusal}
 * for the arguments. Walk errors are made plain, and an unreadable tree refuses the start as unchecked.
 */
export async function hardLinkRefusal(
  checkout: string,
  protectedPaths: readonly string[],
  stateTrees: readonly string[],
): Promise<string | undefined> {
  try {
    return await linkRefusal(checkout, protectedPaths, stateTrees)
  } catch (error) {
    throw new Error(
      asRefusal(
        `the role's hard links could not be checked, so the role does not start: ${errorMessage(error)}`,
      ),
      { cause: error },
    )
  }
}

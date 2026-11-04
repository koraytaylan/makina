/**
 * The hard-link check of a Claude Code factory role's start. Bubblewrap masks protected state by path, so a role
 * cannot name protected state, but a file in its checkout may already be a second name for one of its files (a
 * hard link made before the role started), and a write through that name would change protected state. So the
 * start matches the device and inode of every non-directory entry of the checkout that has more than one link
 * against every non-directory entry of the protected trees. A protected entry is the same name as a checkout
 * entry only when its path is one of that checkout's own names for the inode; any other name for the inode is
 * a link. Symbolic links are entries that are not followed, and directories are walked by their own names.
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

/** The device and inode that identify one file, so two names for one file share a key. */
function inodeKey(stats: BigIntStats): string {
  return `${stats.dev}:${stats.ino}`
}

/**
 * The refusal for a checkout that holds a second name for a file of protected state, or undefined when no
 * non-directory entry of the checkout with several links shares its inode with a protected entry under another
 * name. `checkout` is the role's canonical checkout, and `protectedPaths` the canonical protected trees the role
 * is masked from. Nothing is written, so a refused role leaves no state behind.
 */
export async function hardLinkRefusal(
  checkout: string,
  protectedPaths: readonly string[],
): Promise<string | undefined> {
  try {
    return await linkRefusal(checkout, protectedPaths)
  } catch (error) {
    throw new Error(
      asRefusal(
        `the role's hard links could not be checked, so the role does not start: ${errorMessage(error)}`,
      ),
      { cause: error },
    )
  }
}

/** The refusal {@link hardLinkRefusal} gives, before its walk errors are made plain. */
async function linkRefusal(
  checkout: string,
  protectedPaths: readonly string[],
): Promise<string | undefined> {
  const linked = (await entriesAt(checkout)).filter((entry) => entry.stats.nlink > 1n)
  if (linked.length === 0) {
    return undefined
  }
  const namesByInode = new Map<string, string[]>()
  for (const { path, stats } of linked) {
    const key = inodeKey(stats)
    namesByInode.set(key, [...(namesByInode.get(key) ?? []), path])
  }
  const protectedEntries = (await Promise.all(protectedPaths.map((path) => entriesAt(path)))).flat()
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

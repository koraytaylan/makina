/**
 * The bounded tree walk of the role start's hard-link check (roleHardLinks.ts): it visits every regular file of a tree
 * by its own name, never follows a symbolic link, and counts every directory entry against one budget shared by the
 * whole check, so an oversized tree refuses the start rather than read as clear.
 */

import type { BigIntStats, Dirent } from "node:fs"
import { lstat, readdir } from "node:fs/promises"
import { join } from "node:path"
import { unlessMissing } from "@makina/core/fsPath.ts"
import { inPathTree } from "@makina/core/planPaths.ts"
import { mapBounded, REPEAT, repeatSequentially } from "@makina/core/sequential.ts"

/** The most entries one batch stats at once, so the walk never opens a flood of concurrent reads. */
const MAX_CONCURRENT_STATS = 32
/** The most directories one wave of the walk lists at once; a dependency tree holds thousands of small ones. */
const MAX_CONCURRENT_LISTINGS = 16

/** The entries one check has read so far, shared by every tree of the check. */
interface WalkBudget {
  walked: number
  readonly limit: number
  /** Aborts the walk between directories, so a cancelled start never waits out a whole walk. */
  readonly signal?: AbortSignal
}

/**
 * Visits every regular file at or under `root`, judged by its own name: a directory is read, a symbolic link is never
 * followed, and an entry that vanishes during the walk is skipped. Entry types come from the directory listing, so only
 * a regular file is stat'ed. A tree under an excluded path is not visited. An unreadable directory throws, so the caller
 * refuses the start rather than judge a tree it could not see.
 */
async function scanTree(
  root: string,
  excluded: readonly string[],
  budget: WalkBudget,
  visit: (path: string, stats: BigIntStats) => void,
): Promise<void> {
  const rootStats = await unlessMissing(lstat(root, { bigint: true }))
  if (rootStats === undefined) {
    return
  }
  if (!rootStats.isDirectory()) {
    if (rootStats.isFile()) {
      visit(root, rootStats)
    }
    return
  }
  const scan: ScanContext = { excluded, budget, pending: [root], visit }
  await repeatSequentially<void>(async () => {
    if (scan.pending.length === 0) {
      return
    }
    await scanWave(scan.pending.splice(-MAX_CONCURRENT_LISTINGS).reverse(), scan)
    return REPEAT
  })
}

/** One walk's state: the trees it skips, its shared budget, the directories still to read and its visitor. */
interface ScanContext {
  readonly excluded: readonly string[]
  readonly budget: WalkBudget
  readonly pending: string[]
  readonly visit: (path: string, stats: BigIntStats) => void
}

/**
 * Reads one wave of directories at once, then takes them in order: each directory's entries count against the budget
 * before any of them is stat'ed, its subdirectories join `pending`, and the regular files of the whole wave are stat'ed
 * in bounded batches and visited in listing order, so a walk of the same tree always visits in the same order.
 */
async function scanWave(dirs: readonly string[], scan: ScanContext): Promise<void> {
  const listings = await Promise.all(
    dirs.map((dir) => unlessMissing(readdir(dir, { withFileTypes: true }), [] as Dirent[])),
  )
  scan.budget.signal?.throwIfAborted()
  const files: string[] = []
  listings.forEach((entries, index) => {
    files.push(...listedFiles(dirs[index] ?? "", entries, scan))
  })
  const stats = await mapBounded(files, MAX_CONCURRENT_STATS, (path) =>
    unlessMissing(lstat(path, { bigint: true })),
  )
  stats.forEach((entry, index) => {
    const path = files[index]
    if (path !== undefined && entry?.isFile()) {
      scan.visit(path, entry)
    }
  })
}

/**
 * Counts one directory's entries against the budget, queues its subdirectories outside the excluded trees, and
 * returns the paths of its regular files there.
 */
function listedFiles(dir: string, entries: readonly Dirent[], scan: ScanContext): string[] {
  scan.budget.walked += entries.length
  if (scan.budget.walked > scan.budget.limit) {
    throw new Error(`the trees hold more than ${scan.budget.limit} entries`)
  }
  const kept = entries
    .map((entry) => ({ entry, path: join(dir, entry.name) }))
    .filter(({ path }) => !scan.excluded.some((tree) => inPathTree(path, tree)))
  for (const { entry, path } of kept) {
    if (entry.isDirectory()) {
      scan.pending.push(path)
    }
  }
  return kept.filter(({ entry }) => entry.isFile()).map(({ path }) => path)
}

export { scanTree, type WalkBudget }

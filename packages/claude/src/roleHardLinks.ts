/**
 * The hard-link check of a Claude Code factory role's start. Bubblewrap hides protected state by path, and binds back
 * only the trees a role's shell may write, so a role cannot name protected state by its own path. A second name for a
 * protected file that already exists in a writable tree reaches the same inode, and a write through it changes the
 * state. So the start checks, by device and inode and before any state is written:
 * - a protected file has a name the role can reach (a name the mask does not hide, in a writable tree) while another
 *   of its names is hidden: the reachable name is a second name for protected state, whatever the link count;
 * - a file of role state has more names than the check can see (its protected names and its writable names), so a
 *   name elsewhere could reach the state, and the start is refused. A writable name outside the protected trees is
 *   such a name too.
 * The mask model follows roleConfinement.ts: a directory mask hides its whole tree, except where a mask holds the
 * checkout or its Git directory, which is applied before the binds, so only the names those binds re-expose stay
 * visible. A file mask hides its own path only. A walk is bounded by MAX_LINK_CHECK_ENTRIES over all trees together,
 * and streams the writable trees, so it keeps only the protected entries; the writable trees are walked only when a
 * protected file has more links than names in the protected trees, since only then can a name lie elsewhere. Only regular files have an inode that holds
 * state or code: a symbolic link is never followed, and its own inode is not a protected file, since writing through it
 * reaches its target, which the masks already hide.
 */

import type { BigIntStats } from "node:fs"
import { lstat } from "node:fs/promises"
import { asRefusal, errorMessage } from "@makina/core/errorMessage.ts"
import { unlessMissing } from "@makina/core/fsPath.ts"
import { inPathTree } from "@makina/core/planPaths.ts"
import { forEachSequentially } from "@makina/core/sequential.ts"
import { scanTree, type WalkBudget } from "./roleHardLinksWalk.ts"

/** A protected path with its kind: a directory mask hides its tree, a file mask hides its own path only. */
interface ProtectedRoot {
  readonly path: string
  readonly directory: boolean
}

/** One protected file: every protected name it has, the names the shell can write, and the names the mask hides. */
interface ProtectedFile {
  readonly nlink: bigint
  readonly names: Set<string>
  readonly masked: Set<string>
  readonly writable: Set<string>
  holdsState: boolean
}

/** The device and inode that identify one file, so two names for one file share a key. */
function inodeKey(stats: BigIntStats): string {
  return `${stats.dev}:${stats.ino}`
}

/** The roots that are not inside another root, each once: a tree reached through its enclosing root is not walked twice. */
function outermost(paths: readonly string[]): string[] {
  const unique = [...new Set(paths)]
  return unique.filter((path) => !unique.some((other) => other !== path && inPathTree(path, other)))
}

/** The protected paths that exist, each with its kind; a missing path has no names and hides nothing. */
async function protectedRoots(paths: readonly string[]): Promise<ProtectedRoot[]> {
  const stats = await Promise.all(
    [...new Set(paths)].map((path) => unlessMissing(lstat(path, { bigint: true }))),
  )
  return [...new Set(paths)].flatMap((path, index) => {
    const entry = stats[index]
    if (entry === undefined) {
      return []
    }
    return [{ path, directory: entry.isDirectory() }]
  })
}

/**
 * Whether the shell hides `path` behind a protected root. A file root hides its own path. A directory root that does
 * not hold the checkout or its Git directory is applied after the binds, so it hides its whole tree. A directory root
 * that holds one is applied before them, so only what a bind re-exposes (`exposed`) stays visible.
 */
function isMasked(
  path: string,
  roots: readonly ProtectedRoot[],
  roleTrees: readonly string[],
  exposed: readonly string[],
): boolean {
  return roots.some((root) => {
    if (!root.directory) {
      return path === root.path
    }
    if (!inPathTree(path, root.path)) {
      return false
    }
    if (!roleTrees.some((tree) => inPathTree(tree, root.path))) {
      return true
    }
    return !exposed.some((tree) => inPathTree(path, tree))
  })
}

/**
 * Walks the protected roots and records every protected file by inode: its names, which of them the mask hides, and
 * whether it is role state.
 */
async function protectedFiles(
  roots: readonly ProtectedRoot[],
  check: LinkCheck,
  exposed: readonly string[],
  budget: WalkBudget,
): Promise<Map<string, ProtectedFile>> {
  const files = new Map<string, ProtectedFile>()
  const record = (path: string, stats: BigIntStats): void => {
    const key = inodeKey(stats)
    const file: ProtectedFile = files.get(key) ?? {
      nlink: stats.nlink,
      names: new Set<string>(),
      masked: new Set<string>(),
      writable: new Set<string>(),
      holdsState: false,
    }
    file.names.add(path)
    if (isMasked(path, roots, check.roleTrees, exposed)) {
      file.masked.add(path)
    }
    file.holdsState ||=
      check.stateTrees.some((tree) => inPathTree(path, tree)) &&
      !(check.hostCheckoutTrees ?? []).some((tree) => inPathTree(path, tree))
    files.set(key, file)
  }
  // A root inside another root is reached through that root, so it is not walked a second time.
  const walked = outermost(roots.map((root) => root.path))
  await forEachSequentially(walked, (root) => scanTree(root, [], budget, record))
  return files
}

/** The trees a writable walk skips (unwritable trees and the directory masks that hold no role tree) and the file masks. */
function walkExclusions(
  roots: readonly ProtectedRoot[],
  check: LinkCheck,
): { excluded: string[]; fileRoots: Set<string> } {
  const hiddenTrees = roots
    .filter(
      (root) => root.directory && !check.roleTrees.some((tree) => inPathTree(tree, root.path)),
    )
    .map((root) => root.path)
  const fileRoots = new Set(roots.filter((root) => !root.directory).map((root) => root.path))
  return { excluded: [...check.unwritableTrees, ...hiddenTrees], fileRoots }
}

/**
 * Records, for each protected file, every name in a writable tree. The shell never reaches a file mask's own path or
 * the tree of a directory mask that holds no role tree, so those are not walked; a writable tree is walked wholly.
 */
async function writableNames(
  roots: readonly ProtectedRoot[],
  check: LinkCheck,
  files: ReadonlyMap<string, ProtectedFile>,
  budget: WalkBudget,
): Promise<void> {
  const { excluded, fileRoots } = walkExclusions(roots, check)
  await forEachSequentially(outermost(check.writableTrees), (root) =>
    scanTree(root, excluded, budget, (path, stats) => {
      const file = files.get(inodeKey(stats))
      if (file !== undefined && !fileRoots.has(path)) {
        file.writable.add(path)
      }
    }),
  )
}

/**
 * Records the writable names of protected files whose every name the protected walk already saw: such a file has no
 * name outside the protected trees, so its writable names are exactly the protected names that lie in a writable tree,
 * outside the trees a writable walk skips. The protected roots are canonical, so a writable walk would reach each of
 * those names by the same path.
 */
function seenWritableNames(
  roots: readonly ProtectedRoot[],
  check: LinkCheck,
  files: ReadonlyMap<string, ProtectedFile>,
): void {
  const { excluded, fileRoots } = walkExclusions(roots, check)
  const reachable = (path: string): boolean =>
    check.writableTrees.some((tree) => inPathTree(path, tree)) &&
    !excluded.some((tree) => inPathTree(path, tree)) &&
    !fileRoots.has(path)
  for (const file of files.values()) {
    for (const path of [...file.names].filter(reachable)) {
      file.writable.add(path)
    }
  }
}

/**
 * The refusal for a writable name of a protected file. A file of plugin code is almost always a shared inode from a
 * Bun hard-link install of the checkout's dependencies, so its refusal names the install that avoids the link; a file
 * of role state has no such remedy, only the removal of the name.
 */
function secondNameRefusal(reachable: string, file: ProtectedFile): string {
  if (file.holdsState) {
    return asRefusal(
      `${reachable} is a second name for a protected file, so the role does not start; remove the name`,
    )
  }
  return asRefusal(
    `${reachable} is a second name for a protected file (plugin code), so the role does not start; install the checkout's dependencies with \`bun install --backend copyfile\`, then start the role again`,
  )
}

/**
 * The refusal the check gives, or undefined when no writable name reaches a file the mask hides, and no file of role
 * state has a name the check cannot see.
 */
function linkVerdict(files: ReadonlyMap<string, ProtectedFile>): string | undefined {
  for (const file of files.values()) {
    const [reachable] = file.writable
    const outside = [...file.writable].some((path) => !file.names.has(path))
    if (reachable !== undefined && (file.masked.size > 0 || (file.holdsState && outside))) {
      return secondNameRefusal(reachable, file)
    }
  }
  for (const file of files.values()) {
    const seen = new Set([...file.names, ...file.writable]).size
    if (file.holdsState && file.nlink > BigInt(seen)) {
      return asRefusal(
        `a file of role state has ${file.nlink} names, but the check can see only ${seen} of them, so the role does not start; remove the extra name`,
      )
    }
  }
  return undefined
}

/** The refusal the check gives, or undefined when the start may proceed. */
async function linkRefusal(
  check: LinkCheck,
  signal: AbortSignal | undefined,
): Promise<string | undefined> {
  const budget: WalkBudget = {
    walked: 0,
    limit: check.maxEntries ?? MAX_LINK_CHECK_ENTRIES,
    signal,
  }
  const roots = await protectedRoots(check.protectedPaths)
  const exposed = [
    ...check.roleTrees,
    ...(check.boundTrees ?? []),
    ...check.writableTrees,
    ...check.unwritableTrees,
  ]
  const files = await protectedFiles(roots, check, exposed, budget)
  // A file with as many links as the protected walk saw names has no other name anywhere, so the writable trees are
  // walked only when some protected file has a name the protected walk did not see.
  if ([...files.values()].some((file) => file.nlink > BigInt(file.names.size))) {
    await writableNames(roots, check, files, budget)
  } else {
    seenWritableNames(roots, check, files)
  }
  return linkVerdict(files)
}

/**
 * The refusal the start gets, or undefined when no writable name reaches protected state and no file of role state has
 * a name the check cannot see. Nothing is written, so a refused role leaves no state behind. A walk that cannot be
 * completed (an unreadable tree, or more entries than the bound) refuses the start as unchecked, plainly, and never
 * reads as clear.
 */
export async function hardLinkRefusal(
  check: LinkCheck,
  signal?: AbortSignal,
): Promise<string | undefined> {
  try {
    return await linkRefusal(check, signal)
  } catch (error) {
    // A cancelled start is not an unchecked tree: the abort propagates as the start's own cancellation.
    if (signal?.aborted) {
      throw signal.reason
    }
    throw new Error(
      asRefusal(
        `the role's hard links could not be checked, so the role does not start: ${errorMessage(error)}`,
      ),
      { cause: error },
    )
  }
}

/**
 * The most directory entries one check reads, protected and writable trees together. A larger walk refuses the start
 * as unchecked, so an oversized cache can never read as clear. A role with no declared toolchains (planning, a plan
 * approved before toolchains) writes every home toolchain, which on a developer machine holds well over a million
 * entries (1.7 million, walked in 9.5 s, on 2026-11-05).
 */
export const MAX_LINK_CHECK_ENTRIES = 10_000_000

/** What one start checks: the protected trees and the mask model the shell applies to them. */
export interface LinkCheck {
  /** Canonical protected paths: role state the shell masks and the plugin's code root. */
  readonly protectedPaths: readonly string[]
  /** The subset of `protectedPaths` that holds role state, whose files must have every name the check sees. */
  readonly stateTrees: readonly string[]
  /**
   * Host checkouts inside the state trees (planning checkouts), which are not role state: their files stay masked,
   * so a writable second name still refuses the start, but a name the check cannot see does not. A dependency install
   * links such a checkout's files to a package cache, whose names the check never walks.
   */
  readonly hostCheckoutTrees?: readonly string[]
  /** The checkout and its Git directory: a mask holding one is applied before the binds, which re-expose them. */
  readonly roleTrees: readonly string[]
  /** Other trees the shell binds back after the masks (the shared Git directory, when bound). */
  readonly boundTrees?: readonly string[]
  /** Canonical trees the role's shell or file tools can write. */
  readonly writableTrees: readonly string[]
  /** Canonical trees inside a writable tree that the shell binds read-only or hides (pinned programs, scratch). */
  readonly unwritableTrees: readonly string[]
  /** The bound on entries read; the default is MAX_LINK_CHECK_ENTRIES. */
  readonly maxEntries?: number
}

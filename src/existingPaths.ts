/** Which of several possibly-missing paths exist, at their canonical locations. */
import type { Stats } from "node:fs"
import { canonicalPath, lstatIfPresent } from "./fsPath.ts"

/** An existing path at its canonical location, with that location's own stats (links not followed). */
export interface CanonicalEntry {
  readonly path: string
  readonly stats: Stats
}

/** The canonical entries of those `paths` that exist, each location once, in first-seen order. */
export async function existingCanonicalEntries(
  paths: readonly string[],
): Promise<CanonicalEntry[]> {
  const found = await Promise.all(
    paths.map(async (raw) => {
      const path = await canonicalPath(raw)
      return { path, stats: await lstatIfPresent(path) }
    }),
  )
  const entries = new Map<string, CanonicalEntry>()
  for (const { path, stats } of found) {
    if (stats !== undefined && !entries.has(path)) {
      entries.set(path, { path, stats })
    }
  }
  return [...entries.values()]
}

/** The canonical locations of those `paths` that exist, each once, in first-seen order. */
export async function existingCanonicalPaths(paths: readonly string[]): Promise<string[]> {
  return (await existingCanonicalEntries(paths)).map(({ path }) => path)
}

/** Those `paths` that exist as given, a symbolic link itself counted rather than followed, each once. */
export async function presentPaths(paths: readonly string[]): Promise<string[]> {
  const stats = await Promise.all(paths.map((path) => lstatIfPresent(path)))
  return [...new Set(paths.filter((_, index) => stats[index] !== undefined))]
}

/** Which of several possibly-missing paths exist, at their canonical locations. */
import { canonicalPath, lstatIfPresent } from "./fsPath.ts"

/** The canonical locations of those `paths` that exist, each once, in first-seen order. */
export async function existingCanonicalPaths(paths: readonly string[]): Promise<string[]> {
  const found = await Promise.all(
    paths.map(async (raw) => {
      const path = await canonicalPath(raw)
      return { path, stats: await lstatIfPresent(path) }
    }),
  )
  return [...new Set(found.filter(({ stats }) => stats !== undefined).map(({ path }) => path))]
}

/** Those `paths` that exist as given, a symbolic link itself counted rather than followed, each once. */
export async function presentPaths(paths: readonly string[]): Promise<string[]> {
  const stats = await Promise.all(paths.map((path) => lstatIfPresent(path)))
  return [...new Set(paths.filter((_, index) => stats[index] !== undefined))]
}

import { readdir, rm } from "node:fs/promises"
import { join, sep } from "node:path"
import { removeBuildDirectory } from "../src/execution.ts"

/** A path component naming Git metadata, which no gate ever runs inside. */
const GIT_METADATA = ".git"

/**
 * Delete the per-checkout build directory (under `~/.cache/makina/build`) of a
 * fixture root and of every directory beneath it outside Git metadata, so gates,
 * shells and scratch checkouts run anywhere in the fixture leave no empty build
 * directories behind. Call it before deleting the fixture itself, because the
 * build directory is keyed by checkout path and the walk needs the tree; a fixture
 * that is already gone still has its own root's build directory removed.
 */
export async function removeFixtureBuildDirectories(root: string): Promise<void> {
  const entries = await readdir(root, { recursive: true, withFileTypes: true }).catch(() => [])
  const directories = entries
    .filter((entry) => entry.isDirectory())
    .map((entry) => join(entry.parentPath, entry.name))
    .filter((directory) => !directory.slice(root.length).split(sep).includes(GIT_METADATA))
  await Promise.all([root, ...directories].map(removeBuildDirectory))
}

/** Remove each fixture's build directories, then the fixture itself. */
export async function removeFixtures(roots: readonly string[]): Promise<void> {
  await Promise.all(
    roots.map(async (root) => {
      await removeFixtureBuildDirectories(root)
      await rm(root, { recursive: true, force: true })
    }),
  )
}

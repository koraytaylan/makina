import { join } from "node:path"
import { ensureGitignore } from "./checkpointIgnore.ts"
import { diffPaths } from "./factoryMerge.ts"
import { pathPresent } from "./fsPath.ts"
import { git, gitOk } from "./git.ts"
import { LOCAL_FACTORY_SETTINGS, MAKINA_DIR, statusClean } from "./gitStatus.ts"

/** Stop tracking local factory settings while preserving the user's working copy. */
async function untrackFactorySettings(root: string): Promise<boolean> {
  const tracked = await git(root, ["ls-files", "--error-unmatch", "--", LOCAL_FACTORY_SETTINGS])
  if (tracked.code !== 0) {
    return false
  }
  await gitOk(root, ["rm", "--cached", "-f", "--", LOCAL_FACTORY_SETTINGS])
  return true
}

/**
 * Ignore local settings and untrack a committed copy without moving the base of
 * an existing run; callers use it only before a run creates its branch or after
 * landing, so a saved checkpoint never becomes stale. A checkout with any user
 * change is left untouched, so neither a staged file nor an unstaged
 * `.gitignore` edit is swept into the migration commit; a later call retries.
 * @returns Whether the settings are migrated; `false` when deferred by a dirty checkout.
 * @throws {Error} When the index gained a path the migration did not stage.
 */
async function migrateLocalSettings(root: string): Promise<boolean> {
  if (!(await statusClean(root))) {
    return false
  }
  const ignoreChanged = await ensureGitignore(root)
  const untracked = await untrackFactorySettings(root)
  if (!(ignoreChanged || untracked)) {
    return true
  }
  const owned = new Set([".gitignore", `${MAKINA_DIR}/.gitignore`, LOCAL_FACTORY_SETTINGS])
  await gitOk(root, ["add", "--", ".gitignore"])
  if (await pathPresent(join(root, MAKINA_DIR, ".gitignore"))) {
    await gitOk(root, ["add", "--", `${MAKINA_DIR}/.gitignore`])
  }
  const unexpected = (await diffPaths(root, ["--cached"])).filter((path) => !owned.has(path))
  if (unexpected.length > 0) {
    throw new Error(
      `refusing to commit the local settings migration: unexpected staged path(s): ${unexpected.join(", ")}`,
    )
  }
  await gitOk(root, ["commit", "-m", "chore: ignore makina factory settings"])
  return true
}

export { migrateLocalSettings }

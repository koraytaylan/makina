import { readdir, realpath } from "node:fs/promises"
import { basename, dirname, join, resolve } from "node:path"
import { unlessMissing } from "./fsPath.ts"
import { tryRepositoryRoot } from "./gitRepository.ts"
import { type HostEnvironment, hostEnvironment } from "./hostEnvironment.ts"
import { planDirectoryPattern } from "./patterns.ts"
import { matchesPlanNumber } from "./planNumbers.ts"
import { makinaStateHome, repoKey } from "./stateHome.ts"

/**
 * Legacy external draft staging, outside every repository: drafts staged here
 * are only published under docs/plans/ by `/makina-approve legacy/<N>`;
 * current planning commits on `plans/<slug>` branches instead.
 */
export function draftsBase(environment: HostEnvironment = hostEnvironment()): string {
  const override = environment.MAKINA_DRAFTS_DIR
  if (override) {
    return resolve(override)
  }
  return join(makinaStateHome(), "drafts")
}

/** The staging directory holding this repository's plan drafts. */
export function draftsDir(root: string): string {
  return join(draftsBase(), repoKey(root))
}

/**
 * The staging directory, after its real path is proven outside every Git checkout.
 * @throws {Error} When staging resolves inside a repository, or is missing.
 */
export async function assertDraftsOutsideRepository(root: string): Promise<string> {
  const dir = draftsDir(root)
  if ((await tryRepositoryRoot(await realpath(dir))) !== undefined) {
    throw new Error(`refused: draft staging must be outside every repository: ${dir}`)
  }
  return dir
}

/**
 * Staged draft names (NNNN-slug) for a repository, sorted. A missing staging
 * directory has no drafts; any other read failure throws so callers fail closed.
 */
export async function listDrafts(root: string): Promise<string[]> {
  return (await unlessMissing(readdir(draftsDir(root), { withFileTypes: true }), []))
    .filter((entry) => entry.isDirectory() && planDirectoryPattern.test(entry.name))
    .map((entry) => entry.name)
    .sort()
}

/**
 * Every staged draft a draft argument names: an exact name or a path inside the
 * staging area names one draft; a number names each draft carrying it, so drafts
 * staged independently under one number all match and the caller can refuse.
 */
export function matchDraftNames(drafts: string[], arg: string, staging: string): string[] {
  if (drafts.includes(arg)) {
    return [arg]
  }
  // A path argument pointing inside the staging area.
  // Only the staging area anchors a relative path: the server process cwd is unrelated
  // to the invoking session, so it must never decide which draft an argument names.
  const base = resolve(staging, arg)
  if (dirname(base) === staging && drafts.includes(basename(base))) {
    return [basename(base)]
  }
  return drafts.filter((name) => matchesPlanNumber(name, arg))
}

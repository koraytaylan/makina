import { mkdir, readdir, realpath } from "node:fs/promises"
import { basename, dirname, join, resolve } from "node:path"
import process from "node:process"
import { compareCodeUnits } from "./compare.ts"
import { isGitRepo } from "./git.ts"
import { planDirectoryPattern } from "./patterns.ts"
import { matchesPlanNumber } from "./planNumbers.ts"
import { PLAN_DOCUMENTS, TASK_PACKETS_DIRECTORY } from "./planPaths.ts"
import { makinaStateHome, repoKey } from "./stateHome.ts"

const TASK_PACKET_SORT_ORDER = 10
const OTHER_FILE_SORT_ORDER = 20

/**
 * Legacy external draft staging, outside every repository: drafts staged here
 * are only published under docs/plans/ by `/makina-plan-approve legacy/<N>`;
 * current planning commits on `plans/<slug>` branches instead.
 */
export function draftsBase(): string {
  if (process.env.MAKINA_DRAFTS_DIR) {
    return resolve(process.env.MAKINA_DRAFTS_DIR)
  }
  return join(makinaStateHome(), "drafts")
}

/** The staging directory holding this repository's plan drafts. */
export function draftsDir(root: string): string {
  return join(draftsBase(), repoKey(root))
}

/** Create staging only after its real existing ancestor is proven outside a Git checkout. */
export async function ensureDraftsDir(root: string): Promise<string> {
  const dir = draftsDir(root)
  const ancestor = await existingAncestor(dir)
  if (await isGitRepo(ancestor)) {
    throw new Error(`refused: draft staging must be outside every repository: ${dir}`)
  }
  await mkdir(dir, { recursive: true })
  return dir
}

function existingAncestor(path: string): Promise<string> {
  return realpath(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT" || dirname(path) === path) {
      throw error
    }
    return existingAncestor(dirname(path))
  })
}

/**
 * Staged draft names (NNNN-slug) for a repository, sorted. A missing staging
 * directory has no drafts; any other read failure throws so callers fail closed.
 */
export async function listDrafts(root: string): Promise<string[]> {
  try {
    return (await readdir(draftsDir(root), { withFileTypes: true }))
      .filter((entry) => entry.isDirectory() && planDirectoryPattern.test(entry.name))
      .map((entry) => entry.name)
      .sort()
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return []
    throw error
  }
}

/** Match a draft argument (number, name, or path) to a staged draft name. */
export function matchDraftName(drafts: string[], arg: string, staging: string): string | undefined {
  if (drafts.includes(arg)) {
    return arg
  }
  // A path argument pointing inside the staging area.
  for (const base of [resolve(staging, arg), resolve(arg)]) {
    if (dirname(base) === staging && drafts.includes(basename(base))) {
      return basename(base)
    }
  }
  return drafts.find((name) => matchesPlanNumber(name, arg))
}

/** Return a sorted copy with plan documents before task packets and other files. */
export function planDocOrder(paths: string[]): string[] {
  const rank = (path: string): number => {
    const doc = PLAN_DOCUMENTS.indexOf(path.slice(path.lastIndexOf("/") + 1))
    if (doc >= 0) {
      return doc
    }
    return path.startsWith(`${TASK_PACKETS_DIRECTORY}/`) ||
      path.includes(`/${TASK_PACKETS_DIRECTORY}/`)
      ? TASK_PACKET_SORT_ORDER
      : OTHER_FILE_SORT_ORDER
  }
  return [...paths].sort((a, b) => rank(a) - rank(b) || compareCodeUnits(a, b))
}

/** Every file of a draft directory, as review-ordered relative POSIX paths. */
export async function collectDraftFiles(draftDir: string): Promise<string[]> {
  const found: string[] = []
  const walk = async (dir: string, prefix: string): Promise<void> => {
    await Promise.all(
      (await readdir(dir, { withFileTypes: true })).map(async (entry) => {
        const rel = prefix === "" ? entry.name : `${prefix}/${entry.name}`
        if (entry.isDirectory()) {
          await walk(join(dir, entry.name), rel)
        } else if (entry.isFile()) {
          found.push(rel)
        }
      }),
    )
  }
  await walk(draftDir, "")
  return planDocOrder(found)
}

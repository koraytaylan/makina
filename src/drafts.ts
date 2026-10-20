import { createHash } from "node:crypto"
import { mkdir, readdir, realpath } from "node:fs/promises"
import { homedir } from "node:os"
import { basename, dirname, join, resolve } from "node:path"
import process from "node:process"
import { compareCodeUnits } from "./compare.ts"
import { git, isGitRepo } from "./git.ts"
import { decimalArgumentPattern, planDirectoryPattern } from "./patterns.ts"
import { PLAN_DOCUMENTS, plansDirPath } from "./planPaths.ts"

const REPOSITORY_HASH_LENGTH = 8
/** Digits in a canonical plan number prefix such as `0042` in `0042-slug`. */
export const PLAN_NUMBER_WIDTH = 4
const DECIMAL_RADIX = 10
/** Largest plan number the canonical fixed-width prefix can express. */
const MAX_PLAN_NUMBER = DECIMAL_RADIX ** PLAN_NUMBER_WIDTH - 1
const TASK_PACKET_SORT_ORDER = 10
const OTHER_FILE_SORT_ORDER = 20

/**
 * Format a plan number as its canonical zero-padded prefix.
 * @throws {Error} When the number is not a positive integer within {@link MAX_PLAN_NUMBER},
 * so callers refuse before any repository mutation instead of producing a name the
 * plan directory pattern later rejects.
 */
export function formatPlanNumber(value: number): string {
  if (!Number.isSafeInteger(value) || value < 1 || value > MAX_PLAN_NUMBER) {
    throw new Error(`refused: plan number ${value} exceeds ${MAX_PLAN_NUMBER}`)
  }
  return String(value).padStart(PLAN_NUMBER_WIDTH, "0")
}

/** The numeric prefix of a canonical `NNNN-slug` plan name, or undefined when it has none. */
export function parsePlanNumber(name: string): number | undefined {
  const prefix = name.slice(0, PLAN_NUMBER_WIDTH)
  if (!(decimalArgumentPattern.test(prefix) && name[PLAN_NUMBER_WIDTH] === "-")) return undefined
  return Number.parseInt(prefix, DECIMAL_RADIX)
}

/**
 * Existing plan directory names under docs/plans/; a missing directory has none.
 * @throws {Error} For any other read failure, so numbering and collision checks
 * fail closed instead of treating an unreadable directory as empty.
 */
export async function existingPlans(root: string): Promise<string[]> {
  try {
    return (await readdir(plansDirPath(root)))
      .filter((entry) => planDirectoryPattern.test(entry))
      .sort()
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return []
    throw error
  }
}

/**
 * The next free four-digit plan number for a repository.
 * @throws {Error} When the highest existing number leaves no four-digit successor.
 */
export function nextPlanNumber(plans: string[]): string {
  const highest = plans.reduce((max, name) => Math.max(max, parsePlanNumber(name) ?? 0), 0)
  return formatPlanNumber(highest + 1)
}

/** Makina's per-user state root, honoring `XDG_STATE_HOME` and outside every repository. */
export function makinaStateHome(): string {
  return join(process.env.XDG_STATE_HOME || join(homedir(), ".local", "state"), "makina")
}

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

/** Per-repository staging key: a readable name plus a hash of the root path. */
export function repoKey(root: string): string {
  const hash = createHash("sha1")
    .update(resolve(root))
    .digest("hex")
    .slice(0, REPOSITORY_HASH_LENGTH)
  const name = basename(resolve(root)).replace(/[^a-zA-Z0-9._-]+/gu, "-") || "repo"
  return `${name}-${hash}`
}

/** Basename of a non-bare repository's shared Git directory inside its main worktree. */
const MAIN_GIT_DIRECTORY = ".git"

/**
 * One identity for every checkout of a repository, keyed on its shared Git
 * directory: the main worktree that owns `.git` (spelled exactly as `root`
 * when `root` is that worktree, so existing per-repository state keeps its
 * key), or the common Git directory itself for a bare or separately located
 * repository. A linked worktree therefore shares its main checkout's identity.
 * A path Git cannot resolve (absent, or outside any repository) keeps the
 * per-checkout identity `root`.
 */
export async function repositoryIdentity(root: string): Promise<string> {
  const result = await git(root, ["rev-parse", "--path-format=absolute", "--git-common-dir"]).catch(
    () => undefined,
  )
  const common = result?.code === 0 ? result.stdout.trim() : ""
  if (!common) return root
  if (basename(common) !== MAIN_GIT_DIRECTORY) return common
  const main = dirname(common)
  const [checkout, owner] = await Promise.all([realpath(root), realpath(main)])
  return checkout === owner ? root : main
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

/**
 * Whether `arg` is a decimal plan number naming the `NNNN-slug` plan `name`,
 * such as `4` or `0004` for `0004-add-math`. Non-numeric arguments never match,
 * so a name like `0001-auth` cannot select `0001-auth-core` by prefix.
 */
export function matchesPlanNumber(name: string, arg: string): boolean {
  return (
    decimalArgumentPattern.test(arg) && name.startsWith(`${arg.padStart(PLAN_NUMBER_WIDTH, "0")}-`)
  )
}

/** Return a sorted copy with plan documents before task packets and other files. */
export function planDocOrder(paths: string[]): string[] {
  const rank = (path: string): number => {
    const doc = PLAN_DOCUMENTS.indexOf(path.slice(path.lastIndexOf("/") + 1))
    if (doc >= 0) {
      return doc
    }
    return path.startsWith("tasks/") || path.includes("/tasks/")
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

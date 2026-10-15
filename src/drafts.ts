import { createHash } from "node:crypto"
import { mkdir, readdir, realpath } from "node:fs/promises"
import { homedir } from "node:os"
import { basename, dirname, join, resolve } from "node:path"
import process from "node:process"
import { isGitRepo } from "./git.ts"
import { decimalArgumentPattern, planDirectoryPattern } from "./patterns.ts"

const REPOSITORY_HASH_LENGTH = 8
const PLAN_NUMBER_WIDTH = 4
const TASK_PACKET_SORT_ORDER = 10
const OTHER_FILE_SORT_ORDER = 20

/**
 * Draft staging lives outside every repository: /makina-plan authors plans
 * here, and nothing is written or committed inside the repository until
 * /makina-plan-approve publishes the draft under docs/plans/.
 */
export function draftsBase(): string {
  if (process.env.MAKINA_DRAFTS_DIR) {
    return resolve(process.env.MAKINA_DRAFTS_DIR)
  }
  const state = process.env.XDG_STATE_HOME || join(homedir(), ".local", "state")
  return join(state, "makina", "drafts")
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

/** Staged draft names (NNNN-slug) for a repository, sorted. */
export async function listDrafts(root: string): Promise<string[]> {
  try {
    return (await readdir(draftsDir(root), { withFileTypes: true }))
      .filter((entry) => entry.isDirectory() && planDirectoryPattern.test(entry.name))
      .map((entry) => entry.name)
      .sort()
  } catch {
    return []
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
  if (decimalArgumentPattern.test(arg)) {
    const padded = arg.padStart(PLAN_NUMBER_WIDTH, "0")
    return drafts.find((name) => name.startsWith(`${arg}-`) || name.startsWith(`${padded}-`))
  }
  return undefined
}

/** Review order of draft files: plan documents first, then task packets, then anything else. */
const PLAN_DOCS = ["PLAN.md", "ARCHITECTURE.md", "STATUS.md"]

/** Return a sorted copy with plan documents before task packets and other files. */
export function planDocOrder(paths: string[]): string[] {
  const rank = (path: string): number => {
    const doc = PLAN_DOCS.indexOf(path.slice(path.lastIndexOf("/") + 1))
    if (doc >= 0) {
      return doc
    }
    return path.startsWith("tasks/") || path.includes("/tasks/")
      ? TASK_PACKET_SORT_ORDER
      : OTHER_FILE_SORT_ORDER
  }
  return [...paths].sort((a, b) => rank(a) - rank(b) || a.localeCompare(b))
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

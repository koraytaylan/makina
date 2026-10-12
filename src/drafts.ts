import { createHash } from "node:crypto"
import { homedir } from "node:os"
import { basename, join, resolve } from "node:path"
import { mkdir, readdir } from "node:fs/promises"

/**
 * Draft staging lives outside every repository: /makina-plan authors plans
 * here, and nothing is written or committed inside the repository until
 * /makina-plan-approve publishes the draft under docs/plans/.
 */
export function draftsBase(): string {
  if (process.env.MAKINA_DRAFTS_DIR) return resolve(process.env.MAKINA_DRAFTS_DIR)
  const state = process.env.XDG_STATE_HOME || join(homedir(), ".local", "state")
  return join(state, "makina", "drafts")
}

/** Per-repository staging key: a readable name plus a hash of the root path. */
export function repoKey(root: string): string {
  const hash = createHash("sha1").update(resolve(root)).digest("hex").slice(0, 8)
  const name = basename(resolve(root)).replace(/[^a-zA-Z0-9._-]+/g, "-") || "repo"
  return `${name}-${hash}`
}

/** The staging directory holding this repository's plan drafts. */
export function draftsDir(root: string): string {
  return join(draftsBase(), repoKey(root))
}

export async function ensureDraftsDir(root: string): Promise<string> {
  const dir = draftsDir(root)
  await mkdir(dir, { recursive: true })
  return dir
}

/** Staged draft names (NNNN-slug) for a repository, sorted. */
export async function listDrafts(root: string): Promise<string[]> {
  try {
    return (await readdir(draftsDir(root))).filter((entry) => /^\d{4}-/.test(entry)).sort()
  } catch {
    return []
  }
}

import { readdir } from "node:fs/promises"
import { basename } from "node:path"
import { admissionLockPath, runLockPath, selfRepairLockPath, slugDir } from "./checkpoint.ts"
import { cacheableSignature } from "./dashboardFiles.ts"
import { isMissingFileError } from "./fsPath.ts"
import { boundedTtlCache } from "./hostRegistry.ts"

const LOCK_PATHS = [runLockPath, selfRepairLockPath, admissionLockPath] as const
const MAX_LOCK_FREE_DIRECTORIES = 4096
const LOCK_FREE_DIRECTORIES = boundedTtlCache<{ directory: string; signature: string }>(
  "dashboard.lockFreeDirectories",
  MAX_LOCK_FREE_DIRECTORIES,
  0,
)

/**
 * A fresh directory signature can prove the same lock names are still absent.
 * Never remember a lock's liveness: its owner can exit without any file changing.
 * A failed listing leaves the decision to the individual lock probes.
 */
async function noLockEntries(root: string, slug: string): Promise<boolean> {
  const key = `${root}\0${slug}`
  const cached = LOCK_FREE_DIRECTORIES.get(key)
  const directory = cached?.directory ?? slugDir(root, slug)
  const signature = await cacheableSignature(directory, "directory")
  if (signature !== undefined && cached?.signature === signature) {
    return true
  }
  let entries: string[]
  try {
    entries = await readdir(directory)
  } catch (error) {
    return isMissingFileError(error)
  }
  if (LOCK_PATHS.some((path) => entries.includes(basename(path(root, slug))))) {
    return false
  }
  if (signature !== undefined) {
    if (signature !== (await cacheableSignature(directory, "directory"))) {
      return false
    }
    LOCK_FREE_DIRECTORIES.set(key, { directory, signature })
  }
  return true
}

export { noLockEntries }

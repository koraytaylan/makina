import { readdir } from "node:fs/promises"
import { basename } from "node:path"
import {
  admissionLockPath,
  repairLockPath,
  runLockPath,
  selfRepairLockPath,
  slugDir,
} from "./checkpoint.ts"
import { cacheableSignature, isMissingFileError } from "./fsPath.ts"
import { boundedCacheScan } from "./hostRegistry.ts"

const LOCK_PATHS = [runLockPath, selfRepairLockPath, admissionLockPath, repairLockPath] as const
const MAX_LOCK_FREE_DIRECTORIES = 4096

/** Keep the last poll readable even when this poll visits more directories than fit. */
function startLockScan() {
  return boundedCacheScan<{ directory: string; signature: string }>(
    "dashboard.lockFreeScan",
    MAX_LOCK_FREE_DIRECTORIES,
  )
}

/**
 * A fresh directory signature can prove the same lock names are still absent.
 * Never remember a lock's liveness: its owner can exit without any file changing.
 * A failed listing leaves the decision to the individual lock probes.
 */
async function noLockEntries(root: string, slug: string, scan = startLockScan()): Promise<boolean> {
  const key = `${root}\0${slug}`
  const cached = scan.get(key)
  const directory = cached?.directory ?? slugDir(root, slug)
  const signature = await cacheableSignature(directory, "directory")
  if (signature !== undefined && cached?.signature === signature) {
    scan.keep(key, cached)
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
    scan.keep(key, { directory, signature })
  }
  return true
}

export { MAX_LOCK_FREE_DIRECTORIES, noLockEntries, startLockScan }

import { createHash } from "node:crypto"
import { mkdir, mkdtemp, rm } from "node:fs/promises"
import { homedir } from "node:os"
import { join, resolve } from "node:path"

/** Stable per-checkout artifacts shared by its sequential developer, gate, and reviewer. */
export function buildDirectory(worktree: string): string {
  const key = createHash("sha256").update(resolve(worktree)).digest("hex")
  return join(homedir(), ".cache", "makina", "build", key)
}

/**
 * Delete a checkout's build directory, including its Cargo target output; callers
 * run this once the checkout itself is removed, so no artifacts outlive it.
 * Missing directories are success.
 */
export function removeBuildDirectory(worktree: string): Promise<void> {
  return rm(buildDirectory(worktree), { recursive: true, force: true })
}

/**
 * Isolate Cargo artifacts and disposable scratch space without copying or hardlinking
 * caches; `scratch` is the fresh directory that `variables.TMPDIR` names and `dispose`
 * deletes.
 */
export async function executionEnvironment(worktree: string): Promise<{
  variables: Record<string, string>
  scratch: string
  dispose: () => Promise<void>
}> {
  const directory = buildDirectory(worktree)
  await mkdir(directory, { recursive: true })
  const scratch = await mkdtemp(join(directory, "scratch-"))
  return {
    variables: { CARGO_TARGET_DIR: join(directory, "target"), TMPDIR: scratch },
    scratch,
    dispose: () => rm(scratch, { recursive: true, force: true }),
  }
}

import { createHash } from "node:crypto"
import { mkdir, mkdtemp, rm } from "node:fs/promises"
import { homedir } from "node:os"
import { join, resolve } from "node:path"

/** Stable per-checkout artifacts shared by its sequential developer, gate, and reviewer. */
export function buildDirectory(worktree: string): string {
  const key = createHash("sha256").update(resolve(worktree)).digest("hex")
  return join(homedir(), ".cache", "makina", "build", key)
}

/** Isolate Cargo artifacts and disposable scratch space without copying or hardlinking caches. */
export async function executionEnvironment(worktree: string): Promise<{
  variables: Record<string, string>
  dispose: () => Promise<void>
}> {
  const directory = buildDirectory(worktree)
  await mkdir(directory, { recursive: true })
  const scratch = await mkdtemp(join(directory, "scratch-"))
  return {
    variables: { CARGO_TARGET_DIR: join(directory, "target"), TMPDIR: scratch },
    dispose: () => rm(scratch, { recursive: true, force: true }),
  }
}

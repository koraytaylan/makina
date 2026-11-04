import { chmod, mkdir, realpath, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { errorMessage } from "../src/errorMessage.ts"
import { gitOk } from "../src/git.ts"
import { commonDirectoryAndOwner, owningCheckoutRoot } from "../src/gitRepository.ts"
import { commitAll } from "../src/gitTree.ts"
import { listWorktrees, parseWorktreeListing } from "../src/gitWorktree.ts"
import { EXECUTABLE_MODE, initTestRepository, scratchInto } from "./execution.ts"

/** Larger than a pipe buffer, so Git exiting without reading stdin raises EPIPE. */
export const LARGE_INPUT_BYTES = 1_048_576

export const SHORT_GIT_TIMEOUT_MS = 100

/** How long a background descendant keeps Git's inherited output open after Git exits. */
export const DESCENDANT_HOLD_SECONDS = 5

/** A Git call settling on its own exit finishes far inside the descendant's hold. */
export const SETTLE_BOUND_MS = 3000

export const SHA1_HEX_LENGTH = 40

export const MISSING_OBJECT = "0".repeat(SHA1_HEX_LENGTH)

export const gitDirectories: string[] = []
export const scratchDirectory = scratchInto(gitDirectories, "makina-git-")

/** How far into the future a touched file's stat data moves, so the index sees it as stale. */
export const STALE_STAT_OFFSET_MS = 60_000

/** A committed repository whose post-checkout hook drops a marker into every new checkout. */
export async function repository(): Promise<{ root: string; scratch: string }> {
  const parent = await scratchDirectory()
  const root = join(parent, "repository")
  await mkdir(join(root, ".git-hooks"), { recursive: true })
  await initTestRepository(root)
  await writeFile(join(root, "tracked.txt"), "base\n")
  await commitAll(root, "test: base")
  const hook = join(root, ".git-hooks", "post-checkout")
  await writeFile(hook, "#!/bin/sh\ntouch hook-provisioned\n")
  await chmod(hook, EXECUTABLE_MODE)
  await gitOk(root, ["config", "core.hooksPath", join(root, ".git-hooks")])
  return { root, scratch: join(parent, "scratch") }
}

export async function registeredWorktrees(root: string): Promise<number> {
  return parseWorktreeListing(await listWorktrees(root)).length
}

/** The message `owningCheckoutRoot` rejects with for `cwd`; a resolved call fails the test. */
export async function owningFailure(cwd: string): Promise<string> {
  try {
    await owningCheckoutRoot(cwd)
  } catch (error) {
    return errorMessage(error)
  }
  throw new Error(`owningCheckoutRoot resolved for ${cwd}`)
}

/** A repository whose Git directory lies outside its main working tree, with one linked checkout under the main tree. */
export async function separateGitDirectory(): Promise<{
  main: string
  gitDir: string
  linked: string
}> {
  const base = await realpath(await scratchDirectory())
  const main = join(base, "main")
  const gitDir = join(base, "git-dir")
  await mkdir(main)
  await gitOk(main, ["init", "-q", "--separate-git-dir", gitDir])
  await gitOk(main, ["config", "user.email", "test@example.invalid"])
  await gitOk(main, ["config", "user.name", "test"])
  await gitOk(main, ["config", "commit.gpgsign", "false"])
  await writeFile(join(main, "README"), "readme\n")
  await commitAll(main, "test: init")
  const linked = join(main, ".makina", "factory", "0003-sep", "wt", "task")
  await mkdir(dirname(linked), { recursive: true })
  await gitOk(main, ["worktree", "add", "-q", "--detach", linked])
  return { main, gitDir, linked }
}

/** A main working tree whose separate Git directory is `base/store/.git`, with one linked checkout under it. */
export async function separateDotGitDirectory(): Promise<{
  main: string
  gitDir: string
  linked: string
}> {
  const base = await realpath(await scratchDirectory())
  const main = join(base, "proj")
  const gitDir = join(base, "store", ".git")
  await mkdir(main)
  await mkdir(join(base, "store"))
  await gitOk(main, ["init", "-q", "--separate-git-dir", gitDir])
  await gitOk(main, ["config", "user.email", "test@example.invalid"])
  await gitOk(main, ["config", "user.name", "test"])
  await gitOk(main, ["config", "commit.gpgsign", "false"])
  await writeFile(join(main, "README"), "readme\n")
  await commitAll(main, "test: init")
  const linked = join(main, ".makina", "factory", "0004-named", "wt", "task")
  await mkdir(dirname(linked), { recursive: true })
  await gitOk(main, ["worktree", "add", "-q", "--detach", linked])
  return { main, gitDir, linked }
}

/** The message `commonDirectoryAndOwner` rejects with for `cwd`; a resolved call fails the test. */
export async function commonFailure(cwd: string): Promise<string> {
  try {
    await commonDirectoryAndOwner(cwd)
  } catch (error) {
    return errorMessage(error)
  }
  throw new Error(`commonDirectoryAndOwner resolved for ${cwd}`)
}

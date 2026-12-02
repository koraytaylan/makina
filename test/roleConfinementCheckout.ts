import { mkdir, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { gitOk } from "@makina/core/git.ts"
import { commitAll } from "@makina/core/gitTree.ts"

/**
 * A repository whose Git directory lives outside its working tree (`git init --separate-git-dir`), with one
 * linked checkout under its factory state, so its shared Git directory is not named `.git`.
 */
export async function separateGitDirectoryCheckout(base: string) {
  const main = join(base, "main")
  const gitDir = join(base, "git-dir")
  await mkdir(main)
  await gitOk(main, ["init", "-q", "--separate-git-dir", gitDir])
  await gitOk(main, ["config", "user.email", "test@example.invalid"])
  await gitOk(main, ["config", "user.name", "test"])
  await gitOk(main, ["config", "commit.gpgsign", "false"])
  // Git records no main working tree for a separate Git directory; confinement needs it recorded.
  await gitOk(main, ["config", "core.worktree", main])
  await writeFile(join(main, "README"), "readme\n")
  await commitAll(main, "test: init")
  const checkout = join(main, ".makina", "factory", "plan", "wt", "task")
  await gitOk(main, ["worktree", "add", "-q", "--detach", checkout])
  return { main, gitDir, checkout }
}

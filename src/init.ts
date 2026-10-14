import { lstat, mkdir, realpath, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { currentBranch, git, gitOk, isGitRepo, repositoryRoot } from "./git.ts"
import { PLAN_GUIDE } from "./planGuide.ts"

const FOLDER_NAME = /^[^/\\\p{Cc}]+$/u

/** Initialize the current folder or a new direct child without replacing existing files or history. */
export async function initializeMakina(directory: string, folder = ""): Promise<string> {
  if (folder && (!FOLDER_NAME.test(folder) || [".", "..", ".git"].includes(folder))) {
    throw new Error("folder must be a single new folder name, not a path")
  }
  let root = await realpath(directory)
  if (folder) {
    root = join(root, folder)
    await mkdir(root)
  } else if (await isGitRepo(root)) {
    root = await repositoryRoot(root)
  }
  // A named child must get its own repository, even inside a parent checkout.
  if (folder || !(await isGitRepo(root))) await gitOk(root, ["init", "-q", "-b", "main"])
  const head = await git(root, ["rev-parse", "--verify", "HEAD"])
  if (head.code !== 0) {
    await gitOk(root, ["symbolic-ref", "HEAD", "refs/heads/main"])
    await gitOk(root, ["commit", "--allow-empty", "--only", "-m", "chore: initial commit"])
    await gitOk(root, ["switch", "-c", "develop"])
  }
  if ((await currentBranch(root)) !== "develop") {
    throw new Error("refused: switch to develop before initializing an existing repository")
  }
  await ensureDirectory(join(root, "docs"))
  await ensureDirectory(join(root, "docs", "plans"))
  await ensureDirectory(join(root, ".makina"))
  const guide = await createFile(join(root, "docs", "plans", "README.md"), PLAN_GUIDE)
  const ignore = await createFile(
    join(root, ".makina", ".gitignore"),
    "# Local Makina runtime state; keep shared factory settings trackable.\n/*\n!/.gitignore\n!/factory.toml\n",
  )
  const paths = [
    ...(guide === "created" ? ["docs/plans/README.md"] : []),
    ...(ignore === "created" ? [".makina/.gitignore"] : []),
  ]
  if (paths.length > 0) {
    await gitOk(root, ["add", "--", ...paths])
    await gitOk(root, [
      "commit",
      "--only",
      "-m",
      "chore(makina): initialize plan scaffold",
      "--",
      ...paths,
    ])
  }
  return `Makina initialized in ${root}; docs/plans/README.md ${guide}, .makina/.gitignore ${ignore}; newly created scaffold files committed on develop. Open this directory in OpenCode before authoring or implementing plans.`
}

async function ensureDirectory(path: string): Promise<void> {
  try {
    await mkdir(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
    if (!(await lstat(path)).isDirectory()) throw new Error(`refused: ${path} is not a directory`)
  }
}

async function createFile(path: string, text: string): Promise<string> {
  try {
    await writeFile(path, text, { flag: "wx" })
    return "created"
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
    if (!(await lstat(path)).isFile()) throw new Error(`refused: ${path} is not a regular file`)
    return "preserved (already exists)"
  }
}

import { lstat, mkdir, realpath, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { basename, dirname, join, resolve, sep } from "node:path"
import { currentBranch, git, gitOk, isGitRepo, repositoryRoot } from "./git.ts"
import { PLAN_GUIDE } from "./planGuide.ts"

const UNSAFE_PATH = /[\p{Cc}\\]/u
const HOME_PREFIX = "~/"

/** Expand the current user's home prefix without invoking a shell or expanding other shell syntax. */
export function expandInitializationPath(path: string): string {
  if (path === "~") return homedir()
  if (path.startsWith(HOME_PREFIX)) return join(homedir(), path.slice(HOME_PREFIX.length))
  if (path.startsWith("~")) throw new Error("refused: use ~ or ~/path, not ~user paths")
  return path
}

/** Initialize the current checkout or an explicit path, returning its canonical directory for session movement. */
export async function initializeMakina(
  directory: string,
  folder = "",
): Promise<{ directory: string; report: string }> {
  const root = await initializationDirectory(directory, folder)
  // Explicit paths initialize that folder, not an enclosing repository.
  const inside = await isGitRepo(root)
  if (!inside || (await repositoryRoot(root)) !== root) {
    await gitOk(root, ["init", "-q", "-b", "main"])
  }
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
  return {
    directory: root,
    report: `Makina initialized in ${root}; docs/plans/README.md ${guide}, .makina/.gitignore ${ignore}; newly created scaffold files committed on develop.`,
  }
}

async function initializationDirectory(directory: string, folder: string): Promise<string> {
  if (UNSAFE_PATH.test(folder) || folder.split(sep).includes(".git")) {
    throw new Error(
      "refused: initialization path contains control characters, backslashes, or .git",
    )
  }
  const base = await realpath(directory)
  const root = await canonicalTarget(resolve(base, expandInitializationPath(folder)))
  if (root.split(sep).includes(".git")) throw new Error("refused: cannot initialize inside .git")
  await mkdir(root, { recursive: true })
  return !folder && (await isGitRepo(root)) ? repositoryRoot(root) : root
}

async function canonicalTarget(path: string): Promise<string> {
  try {
    return await realpath(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
    return join(await canonicalTarget(dirname(path)), basename(path))
  }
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

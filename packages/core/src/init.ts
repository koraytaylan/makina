import { lstat, mkdir, realpath, rm, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { join, resolve, sep } from "node:path"
import { configuredBaseBranch, readFactoryConfigText, writeFactoryConfigText } from "./config.ts"
import { editedConfig } from "./configEdit.ts"
import { BASE_BRANCH_KEY } from "./externalKeys.ts"
import { canonicalPath } from "./fsCanonicalPath.ts"
import { git, gitOk } from "./git.ts"
import { currentBranch, resolveRevision, tryRepositoryRoot } from "./gitRepository.ts"
import { LOCAL_FACTORY_SETTINGS, MAKINA_DIR } from "./gitStatus.ts"
import { hostRefusal } from "./hostSupport.ts"
import { planGuide } from "./planGuide.ts"
import { PLAN_RECORDS_ROOT, plansDirPath } from "./planPaths.ts"
import { DEFAULT_BASE_BRANCH, type ToolCalling } from "./types.ts"

const UNSAFE_PATH = /[\p{Cc}\\]/u
const HOME_PREFIX = "~/"
const SCAFFOLD_COMMIT_SUBJECT = "chore(makina): initialize plan scaffold"
/** Authoring guide scaffolded inside the plan records directory. */
const PLAN_GUIDE_FILE = "README.md"

/** Expand the current user's home prefix without invoking a shell or expanding other shell syntax. */
function expandInitializationPath(path: string): string {
  if (path === "~") {
    return homedir()
  }
  if (path.startsWith(HOME_PREFIX)) {
    return join(homedir(), path.slice(HOME_PREFIX.length))
  }
  if (path.startsWith("~")) {
    throw new Error("refused: use ~ or ~/path, not ~user paths")
  }
  return path
}

/** Initialize the current checkout or an explicit path, returning its canonical directory for session movement. */
async function initializeMakina(
  directory: string,
  folder: string | undefined,
  toolCalling: ToolCalling,
): Promise<{ directory: string; report: string }> {
  const { root, isRoot } = await initializationDirectory(directory, folder ?? "")
  // Explicit paths initialize that folder, not an enclosing repository.
  if (!isRoot) {
    await gitOk(root, ["init", "-q"])
  }
  const { branch, savedSettings } = await baseBranchOf(root)
  if ((await resolveRevision(root, "HEAD")) === undefined) {
    await gitOk(root, ["commit", "--allow-empty", "--only", "-m", "chore: initial commit"])
  }
  await ensureDirectory(join(root, "docs"))
  await ensureDirectory(plansDirPath(root))
  await ensureDirectory(join(root, MAKINA_DIR))
  // The guide names the tool-calling form of the host that ran /makina-init.
  const guide = await createFile(join(plansDirPath(root), PLAN_GUIDE_FILE), planGuide(toolCalling))
  const ignore = await createFile(
    join(root, MAKINA_DIR, ".gitignore"),
    "# Local Makina runtime state and settings.\n/*\n!/.gitignore\n",
  )
  const guidePath = `${PLAN_RECORDS_ROOT}/${PLAN_GUIDE_FILE}`
  const ignorePath = `${MAKINA_DIR}/.gitignore`
  let choice: string[]
  if (guide === "created") {
    choice = [guidePath]
  } else {
    choice = []
  }
  let choice2: string[]
  if (ignore === "created") {
    choice2 = [ignorePath]
  } else {
    choice2 = []
  }
  const paths = [...choice, ...choice2]
  await commitScaffold(root, paths)
  let saved = ""
  if (savedSettings !== undefined) {
    await writeFactoryConfigText(root, savedSettings)
    saved = ` Base branch ${branch} saved as base_branch in ${LOCAL_FACTORY_SETTINGS}.`
  }
  let committed: string
  if (paths.length > 0) {
    committed = `committed ${paths.join(" and ")} on ${branch} as "${SCAFFOLD_COMMIT_SUBJECT}"`
  } else {
    committed = "nothing new to commit"
  }
  return {
    directory: root,
    report: `Makina initialized in ${root}; ${guidePath} ${guide}, ${ignorePath} ${ignore}; ${committed}.${saved}`,
  }
}

/**
 * The branch the scaffold is committed on, which is the repository's base branch: the one its settings name, else the
 * one it is on, whatever that is called. A branch other than the default is returned with the settings text that
 * names it, to be saved once the scaffold is committed, so every later command works on the same branch.
 * @throws {Error} When HEAD is detached, or the settings name another branch than the checked-out one.
 */
async function baseBranchOf(root: string): Promise<{ branch: string; savedSettings?: string }> {
  const current = await currentBranch(root)
  if (current === "") {
    throw new Error("refused: check out the branch to initialize on; HEAD is detached")
  }
  const configured = await configuredBaseBranch(root)
  if (configured !== undefined) {
    if (configured !== current) {
      throw new Error(
        `refused: switch to ${configured}, the base_branch in ${LOCAL_FACTORY_SETTINGS}, before initializing an existing repository`,
      )
    }
    return { branch: current }
  }
  if (current === DEFAULT_BASE_BRANCH) {
    return { branch: current }
  }
  const edited = editedConfig(await readFactoryConfigText(root), { [BASE_BRANCH_KEY]: current })
  return { branch: current, savedSettings: edited.text }
}

/**
 * Commit exactly the scaffold files this call created. A failed commit (no
 * identity, rejecting hook) unstages and removes those files before rethrowing,
 * so a rerun recreates and commits them instead of reporting them as preserved.
 */
async function commitScaffold(root: string, paths: string[]): Promise<void> {
  if (paths.length === 0) {
    return
  }
  try {
    await gitOk(root, ["add", "--", ...paths])
    await gitOk(root, ["commit", "--only", "-m", SCAFFOLD_COMMIT_SUBJECT, "--", ...paths])
  } catch (error) {
    await git(root, ["reset", "-q", "--", ...paths])
    await Promise.all(paths.map((path) => rm(join(root, path), { force: true })))
    throw error
  }
}

/**
 * Resolve the canonical directory to initialize and whether it is already a
 * checkout root, with a single Git probe. Without a folder an enclosing
 * checkout's root is used; an explicit folder is initialized itself, so an
 * enclosing repository leaves `isRoot` false.
 * @throws {Error} When the path is unsafe, lies inside `.git`, or lies where makina does not work (hostSupport.ts).
 */
async function initializationDirectory(
  directory: string,
  folder: string,
): Promise<{ root: string; isRoot: boolean }> {
  if (UNSAFE_PATH.test(folder) || folder.split(sep).includes(".git")) {
    throw new Error(
      "refused: initialization path contains control characters, backslashes, or .git",
    )
  }
  const base = await realpath(directory)
  const root = await canonicalPath(resolve(base, expandInitializationPath(folder)))
  if (root.split(sep).includes(".git")) {
    throw new Error("refused: cannot initialize inside .git")
  }
  // Refused before anything is created, so a person learns it here and not at the first run.
  const host = await hostRefusal(root)
  if (host !== undefined) {
    throw new Error(host)
  }
  await mkdir(root, { recursive: true })
  const found = await tryRepositoryRoot(root)
  let target: string
  if (!folder && found !== undefined) {
    target = found
  } else {
    target = root
  }
  return { root: target, isRoot: found === target }
}

async function ensureDirectory(path: string): Promise<void> {
  try {
    await mkdir(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
      throw error
    }
    if (!(await lstat(path)).isDirectory()) {
      throw new Error(`refused: ${path} is not a directory`, { cause: error })
    }
  }
}

async function createFile(path: string, text: string): Promise<string> {
  try {
    await writeFile(path, text, { flag: "wx" })
    return "created"
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
      throw error
    }
    if (!(await lstat(path)).isFile()) {
      throw new Error(`refused: ${path} is not a regular file`, { cause: error })
    }
    return "preserved (already exists)"
  }
}

export { expandInitializationPath, initializeMakina }

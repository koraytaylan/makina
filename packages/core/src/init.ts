import { lstat, mkdir, realpath, rm, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { join, resolve, sep } from "node:path"
import { configuredBaseBranch, readFactoryConfigText } from "./config.ts"
import { editedInitSettings } from "./configInitEdit.ts"
import { canonicalPath } from "./fsCanonicalPath.ts"
import { git, gitOk } from "./git.ts"
import { currentBranch, resolveRevision, tryRepositoryRoot } from "./gitRepository.ts"
import { LOCAL_FACTORY_SETTINGS, MAKINA_DIR } from "./gitStatus.ts"
import { hostRefusal } from "./hostSupport.ts"
import type { InitAnswers } from "./initAnswers.ts"
import {
  answersFor,
  type InitOptions,
  PLAN_GUIDE_FILE,
  remoteForgeOf,
  saveSettings,
} from "./initSettings.ts"
import { planGuide } from "./planGuide.ts"
import { PLAN_RECORDS_ROOT, plansDirPath } from "./planPaths.ts"
import { DEFAULT_BASE_BRANCH, type ForgeKind, type ToolCalling } from "./types.ts"

const UNSAFE_PATH = /[\p{Cc}\\]/u
const HOME_PREFIX = "~/"
const SCAFFOLD_COMMIT_SUBJECT = "chore(makina): initialize plan scaffold"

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
  options: InitOptions = {},
): Promise<{ directory: string; report: string }> {
  const { root, isRoot } = await initializationDirectory(directory, folder ?? "")
  // Refusals that need no answer come before the first question.
  let existing: Awaited<ReturnType<typeof baseBranchOf>> | undefined
  if (isRoot) {
    existing = await baseBranchOf(root)
  }
  // A folder that is not yet a repository root has no remote of its own: an enclosing one is not read.
  let remoteForge: ForgeKind | undefined
  if (isRoot) {
    remoteForge = await remoteForgeOf(root)
  }
  const answers = await answersFor(root, remoteForge, options)
  // The answers are proven against the settings the folder has before anything is created.
  editedInitSettings(await readFactoryConfigText(root), answers, { remoteForge })
  // Explicit paths initialize that folder, not an enclosing repository.
  if (!isRoot) {
    await gitOk(root, ["init", "-q"])
  }
  const { branch, saveBranch } = existing ?? (await baseBranchOf(root))
  if ((await resolveRevision(root, "HEAD")) === undefined) {
    await gitOk(root, ["commit", "--allow-empty", "--only", "-m", "chore: initial commit"])
  }
  await ensureDirectory(join(root, MAKINA_DIR))
  const scaffold = await commitPlanScaffold(root, toolCalling, answers)
  const settings = await saveSettings(root, { branch, saveBranch }, answers, remoteForge)
  return {
    directory: root,
    report: `Makina initialized in ${root}; ${scaffold.created}${scaffold.committed(branch)}.${settings}`,
  }
}

/**
 * Creates and commits the plan guide and the ignore rules, or nothing when the work does not come
 * from plans in the repository or the person declined the guide: then the settings are all there is.
 */
async function commitPlanScaffold(
  root: string,
  toolCalling: ToolCalling,
  answers: InitAnswers,
): Promise<{ created: string; committed: (branch: string) => string }> {
  if ((answers.source ?? "plans") !== "plans" || answers.guide === "no") {
    return { created: "no plan guide added", committed: () => "; nothing committed" }
  }
  await ensureDirectory(join(root, "docs"))
  await ensureDirectory(plansDirPath(root))
  // The guide names the tool-calling form of the host that ran /makina-init.
  const guide = await createFile(join(plansDirPath(root), PLAN_GUIDE_FILE), planGuide(toolCalling))
  const ignore = await createFile(
    join(root, MAKINA_DIR, ".gitignore"),
    "# Local Makina runtime state and settings.\n/*\n!/.gitignore\n",
  )
  const guidePath = `${PLAN_RECORDS_ROOT}/${PLAN_GUIDE_FILE}`
  const ignorePath = `${MAKINA_DIR}/.gitignore`
  const states = [guide, ignore]
  const paths = [guidePath, ignorePath].filter((_path, index) => states[index] === "created")
  await commitScaffold(root, paths)
  return {
    created: `${guidePath} ${guide}, ${ignorePath} ${ignore}`,
    committed: (branch) => {
      if (paths.length === 0) {
        return "; nothing new to commit"
      }
      return `; committed ${paths.join(" and ")} on ${branch} as "${SCAFFOLD_COMMIT_SUBJECT}"`
    },
  }
}

/**
 * The branch the scaffold is committed on, which is the repository's base branch: the one its settings name, else the
 * one it is on, whatever that is called. Whether it must be saved as the settings' base branch is returned too, so
 * every later command works on the same branch.
 * @throws {Error} When HEAD is detached, or the settings name another branch than the checked-out one.
 */
async function baseBranchOf(root: string): Promise<{ branch: string; saveBranch: boolean }> {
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
    return { branch: current, saveBranch: false }
  }
  return { branch: current, saveBranch: current !== DEFAULT_BASE_BRANCH }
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

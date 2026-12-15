import { lstat, mkdir, realpath, rm, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { join, resolve, sep } from "node:path"
import { INIT_COMMAND_TEXT } from "./commandText.ts"
import { configuredBaseBranch, parseFactoryConfig, readFactoryConfig } from "./config.ts"
import { editedInitSettings } from "./configInitEdit.ts"
import { refusalOf } from "./errorMessage.ts"
import { canonicalPath } from "./fsCanonicalPath.ts"
import { PRIVATE_DIRECTORY_MODE, pathPresent } from "./fsPath.ts"
import { git, gitOk } from "./git.ts"
import { currentBranch, resolveRevision, tryRepositoryRoot } from "./gitRepository.ts"
import { LOCAL_FACTORY_SETTINGS, MAKINA_DIR } from "./gitStatus.ts"
import { hostRefusal } from "./hostSupport.ts"
import type { InitAnswers } from "./initAnswers.ts"
import { SKIP_CHECK_FLAG } from "./initAnswers.ts"
import {
  answersFor,
  guidePresent,
  type InitAnswered,
  type InitOptions,
  PLAN_GUIDE_FILE,
  remoteForgeFor,
  saveSettings,
} from "./initSettings.ts"
import { checkInitSettings } from "./initVerify.ts"
import type { InitCheck } from "./initWizardAsk.ts"
import { planGuide } from "./planGuide.ts"
import { PLAN_RECORDS_ROOT, plansDirPath } from "./planPaths.ts"
import {
  DEFAULT_BASE_BRANCH,
  type FactoryConfig,
  type ForgeKind,
  type ToolCalling,
} from "./types.ts"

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
  const { root, isRoot, present } = await initializationDirectory(directory, folder ?? "")
  // Refusals that need no answer come before the first question.
  let existing: Awaited<ReturnType<typeof baseBranchOf>> | undefined
  if (isRoot) {
    existing = await baseBranchOf(root)
  }
  // A folder that is not yet a repository root has no remote of its own: an enclosing one is not read.
  let remoteForge: ForgeKind | undefined
  if (isRoot) {
    remoteForge = await remoteForgeFor(root, options)
  }
  const answered = await answersFor(root, remoteForge, options)
  const { answers } = answered
  // The answers are proven against the settings the folder has, and the services they name are
  // reached once, before anything is created.
  const settings = await readFactoryConfig(root)
  let config: FactoryConfig
  if (Object.keys(answers).length === 0) {
    config = parseFactoryConfig(settings.text)
  } else {
    ;({ config } = editedInitSettings(settings.text, answers, { remoteForge }))
  }
  const check = await checkedSettings({
    root,
    config,
    answered,
    skipCheck: options.skipCheck,
    present,
  })
  if (!present) {
    await mkdir(root, { recursive: true })
  }
  // Explicit paths initialize that folder, not an enclosing repository.
  if (!isRoot) {
    await gitOk(root, ["init", "-q"])
  }
  const { branch, saveBranch } = existing ?? (await baseBranchOf(root))
  if ((await resolveRevision(root, "HEAD")) === undefined) {
    await gitOk(root, ["commit", "--allow-empty", "--only", "-m", "chore: initial commit"])
  }
  await ensureDirectory(join(root, MAKINA_DIR), PRIVATE_DIRECTORY_MODE)
  const scaffold = await commitPlanScaffold(
    root,
    toolCalling,
    await addsScaffold(root, config, answers, settings.exists),
  )
  const saved = await saveSettings(root, { branch, saveBranch }, answers, remoteForge)
  return {
    directory: root,
    report: `Makina initialized in ${root}; ${scaffold.created}${scaffold.committed(branch)}.${saved}${checkReport(check)}`,
  }
}

/** The check a run reports: the wizard's own when it made one, else the services the settings name, reached now. */
async function checkedSettings(input: {
  root: string
  config: FactoryConfig
  answered: InitAnswered
  skipCheck: boolean | undefined
  present: boolean
}): Promise<InitCheck | undefined> {
  const { root, config, answered, skipCheck, present } = input
  if (skipCheck === true) {
    return undefined
  }
  if (!present && answered.check === undefined) {
    if ((config.source?.kind ?? "plans") !== "plans" || config.delivery?.kind === "pull_request") {
      return undefined
    }
    return { ok: true, lines: [] }
  }
  const check = answered.check ?? (await checkInitSettings({ root, config }))
  if (!check.ok && answered.stated) {
    throw new Error(
      refusalOf(
        `${check.lines.join(" ")} Nothing was changed; fix that and run /${INIT_COMMAND_TEXT.name} again, or add --${SKIP_CHECK_FLAG} to save the settings as they are.`,
      ),
    )
  }
  return check
}

/** What the check says in the report: that it passed, or that the settings were saved without it passing. */
function checkReport(check: InitCheck | undefined): string {
  if (check === undefined) {
    return ` Check skipped: the services were not reached (--${SKIP_CHECK_FLAG}).`
  }
  if (check.lines.length === 0) {
    return ""
  }
  if (check.ok) {
    return ` Check passed: ${check.lines.join(" ")}`
  }
  return ` Check failed: ${check.lines.join(" ")} The settings were kept as given; fix that and run /${INIT_COMMAND_TEXT.name} again.`
}

/**
 * Whether the plan scaffold is added: only when the settings the run ends with take work from plans in
 * the repository and the guide is not declined. A folder already set up gets it only when this run asks
 * for the guide, or already has it; an unasked guide leaves its repository as it is.
 */
async function addsScaffold(
  root: string,
  config: FactoryConfig,
  answers: InitAnswers,
  setUp: boolean,
): Promise<boolean> {
  if ((config.source?.kind ?? "plans") !== "plans" || answers.guide === "no") {
    return false
  }
  return answers.guide === "yes" || !setUp || (await guidePresent(root))
}

/**
 * Creates and commits the plan guide and the ignore rules when `adds`, or nothing: then the settings
 * are all there is.
 */
async function commitPlanScaffold(
  root: string,
  toolCalling: ToolCalling,
  adds: boolean,
): Promise<{ created: string; committed: (branch: string) => string }> {
  if (!adds) {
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
 * identity, a failed signature) unstages and removes those files before rethrowing,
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
 * enclosing repository leaves `isRoot` false. A folder that does not exist yet is not created here,
 * so a later refusal leaves nothing behind.
 * @throws {Error} When the path is unsafe, lies inside `.git`, lies where makina does not work (hostSupport.ts),
 * or is not a directory.
 */
async function initializationDirectory(
  directory: string,
  folder: string,
): Promise<{ root: string; isRoot: boolean; present: boolean }> {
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
  if (!(await pathPresent(root))) {
    return { root, isRoot: false, present: false }
  }
  // An existing path that is not a directory is refused here.
  await mkdir(root, { recursive: true })
  const found = await tryRepositoryRoot(root)
  let target: string
  if (!folder && found !== undefined) {
    target = found
  } else {
    target = root
  }
  return { root: target, isRoot: found === target, present: true }
}

async function ensureDirectory(path: string, mode?: number): Promise<void> {
  try {
    await mkdir(path, { mode })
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

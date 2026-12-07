/**
 * What `/makina-init` is told beyond its folder, and how its answers come about: stated as flags, or
 * asked for in a wizard when a dialog can ask and the folder has no settings yet; then written to the
 * local settings file, which Git ignores, so the settings are never a commit.
 */
import { join } from "node:path"
import { factoryConfigPath, readFactoryConfigText, writeFactoryConfigText } from "./config.ts"
import { editedConfig } from "./configEdit.ts"
import { editedInitSettings } from "./configInitEdit.ts"
import { refusalOf } from "./errorMessage.ts"
import { BASE_BRANCH_KEY } from "./externalKeys.ts"
import { pathPresent } from "./fsPath.ts"
import { git } from "./git.ts"
import { LOCAL_FACTORY_SETTINGS } from "./gitStatus.ts"
import type { InitAnswers } from "./initAnswers.ts"
import { runInitWizard } from "./initWizard.ts"
import type { InitAsk } from "./initWizardAsk.ts"
import { plansDirPath } from "./planPaths.ts"
import { forgeOfHost, parseRemoteUrl } from "./remoteRepository.ts"
import type { ForgeKind } from "./types.ts"

/** The file the plan guide is scaffolded as, inside the plan records directory. */
const PLAN_GUIDE_FILE = "README.md"

/** The dialog a host asks the setup wizard through, when it can ask. */
interface InitWizardPort {
  readonly ask: InitAsk
  readonly signal: AbortSignal
  /** The model names this host offers for the role questions. */
  readonly roleModels?: readonly string[] | undefined
}

/** What the command was told beyond its folder. */
interface InitOptions {
  /** Answers stated as flags; any of them skips the wizard. */
  readonly answers?: InitAnswers
  /** Ask the wizard again for a repository that is already set up. */
  readonly setup?: boolean
  /** Absent, nothing is asked and the defaults apply: plans kept in the repository. */
  readonly wizard?: InitWizardPort
}

/**
 * Whether this is the first setup of the folder: it has neither settings nor the plan guide, so a
 * wizard has not answered for it yet and a rerun stays quiet.
 */
async function isFirstSetup(root: string): Promise<boolean> {
  const settings = await pathPresent(factoryConfigPath(root))
  const guide = await pathPresent(join(plansDirPath(root), PLAN_GUIDE_FILE))
  return !(settings || guide)
}

/** The forge the repository's `origin` remote is on, when its host names one. */
async function remoteForgeOf(root: string): Promise<ForgeKind | undefined> {
  const result = await git(root, ["remote", "get-url", "origin"])
  if (result.code !== 0) {
    return undefined
  }
  const repository = parseRemoteUrl(result.stdout.trim())
  if (repository === undefined) {
    return undefined
  }
  return forgeOfHost(repository.host)
}

/**
 * The answers the settings are written from: those stated as flags, else the wizard's when a dialog
 * can ask and this is the first setup (or `--setup` asks again), else none.
 * @throws {Error} A refusal when the wizard was dismissed, so nothing is changed.
 */
async function answersFor(
  root: string,
  remoteForge: ForgeKind | undefined,
  options: InitOptions,
): Promise<InitAnswers> {
  const stated = options.answers ?? {}
  const { wizard } = options
  if (Object.keys(stated).length > 0 || wizard === undefined) {
    return stated
  }
  if (!(options.setup === true || (await isFirstSetup(root)))) {
    return {}
  }
  const answered = await runInitWizard(wizard.ask, wizard.signal, {
    remoteForge,
    roleModels: wizard.roleModels,
  })
  if (answered === undefined) {
    throw new Error(refusalOf("the setup was dismissed, so nothing was changed"))
  }
  return answered
}

/**
 * Writes the settings the base branch and the answers call for, and says what was saved. The file is
 * local and ignored by Git, so nothing here is committed.
 */
async function saveSettings(
  root: string,
  base: { branch: string; saveBranch: boolean },
  answers: InitAnswers,
  remoteForge: ForgeKind | undefined,
): Promise<string> {
  const original = await readFactoryConfigText(root)
  let text = original
  let report = ""
  const { branch, saveBranch } = base
  if (saveBranch) {
    ;({ text } = editedConfig(text, { [BASE_BRANCH_KEY]: branch }))
    report += ` Base branch ${branch} saved as base_branch in ${LOCAL_FACTORY_SETTINGS}.`
  }
  if (Object.keys(answers).length > 0) {
    const { text: edited, config } = editedInitSettings(text, answers, { remoteForge })
    text = edited
    report += ` Settings written to ${LOCAL_FACTORY_SETTINGS}: work from ${config.source?.kind ?? "plans"}, delivery ${config.delivery?.kind ?? "local"}.`
  }
  if (text !== original) {
    await writeFactoryConfigText(root, text)
  }
  return report
}

export type { InitOptions, InitWizardPort }
export { answersFor, PLAN_GUIDE_FILE, remoteForgeOf, saveSettings }

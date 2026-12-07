/**
 * What `/makina-init` is told beyond its folder, and how its answers come about: stated as flags, which
 * change only what they state, or asked for in a wizard whenever a dialog can ask, which offers what
 * the settings already say as its defaults; then checked against the services they name and written to
 * the local settings file, which Git ignores, so the settings are never a commit.
 */
import { join } from "node:path"
import { factoryConfigPath, readFactoryConfigText, writeFactoryConfigText } from "./config.ts"
import { editedConfig } from "./configEdit.ts"
import { editedInitSettings } from "./configInitEdit.ts"
import { errorMessage, refusalOf } from "./errorMessage.ts"
import { BASE_BRANCH_KEY } from "./externalKeys.ts"
import { pathPresent } from "./fsPath.ts"
import { git } from "./git.ts"
import { LOCAL_FACTORY_SETTINGS } from "./gitStatus.ts"
import type { InitAnswers } from "./initAnswers.ts"
import { type CredentialSetup, keychainSetup } from "./initCredentials.ts"
import { carriedAnswers, currentAnswers, otherCurrentAnswers } from "./initCurrent.ts"
import { checkInitSettings } from "./initVerify.ts"
import { runInitWizard } from "./initWizard.ts"
import type { InitAsk, InitCheck, InitWizardContext } from "./initWizardAsk.ts"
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
  /** How a keychain token the check finds missing is provided; absent, the system's prompt and keychain. */
  readonly credentials?: CredentialSetup | undefined
}

/** What a wizard's check leaves behind and how it provides a missing token. */
interface WizardChecks {
  /** The check made last, which a host reads to learn whether the answers were saved after a failure. */
  last?: InitCheck
  /** How a keychain token the check finds missing is provided; absent, the system's prompt and keychain. */
  readonly credentials?: CredentialSetup | undefined
}

/** What the command was told beyond its folder. */
interface InitOptions {
  /** Answers stated as flags; any of them skips the wizard and changes only what they state. */
  readonly answers?: InitAnswers
  /** Accepted for scripts that still pass it: the wizard is asked on every run now. */
  readonly setup?: boolean
  /** Save answers whose check failed, instead of refusing them. */
  readonly skipCheck?: boolean
  /** Absent, nothing is asked and the settings stay as they are. */
  readonly wizard?: InitWizardPort
}

/** What the answers of a run came to: the answers, and the check made of them when one was. */
interface InitAnswered {
  readonly answers: InitAnswers
  readonly check?: InitCheck | undefined
  /** Whether a person stated them as flags, which a failed check then refuses. */
  readonly stated: boolean
}

/** How long the check of the settings may take when its caller has no signal. */
const SETTINGS_PROOF_REFUSAL = "the settings cannot be proven"

/** Whether the plan guide is in the repository already. */
function guidePresent(root: string): Promise<boolean> {
  return pathPresent(join(plansDirPath(root), PLAN_GUIDE_FILE))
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
 * What the flags state, laid over what the settings already say: a source or delivery the flags do
 * not change is kept whole, so `--concurrency 4` alone leaves Jira and its query as they are.
 */
function overCurrent(current: InitAnswers, stated: InitAnswers): InitAnswers {
  const source = stated.source ?? current.source ?? "plans"
  const sourceChanged = stated.source !== undefined && stated.source !== current.source
  const deliveryChanged =
    (stated.delivery !== undefined && stated.delivery !== current.delivery) ||
    (stated.forge !== undefined && stated.forge !== current.forge)
  const kept: InitAnswers[] = [otherCurrentAnswers(current)]
  if (!sourceChanged) {
    kept.push(carriedAnswers(current, "source", source))
  }
  if (!deliveryChanged) {
    kept.push(carriedAnswers(current, "delivery", source))
  }
  return Object.assign({}, ...kept, stated)
}

/** The check of answers laid over the settings text: a combination no settings can hold fails it with the reason. */
async function checkAnswers(
  settings: { root: string; text: string; remoteForge: ForgeKind | undefined },
  answers: InitAnswers,
  credentials: CredentialSetup,
): Promise<InitCheck> {
  const { root, text, remoteForge } = settings
  try {
    const { config } = editedInitSettings(text, answers, { remoteForge })
    return await checkInitSettings({ root, config }, undefined, credentials)
  } catch (error) {
    return { ok: false, lines: [`${SETTINGS_PROOF_REFUSAL}: ${errorMessage(error)}`] }
  }
}

/** What a wizard is told of the folder: its settings as defaults, its guide, and how to check answers. */
async function wizardContext(
  root: string,
  remoteForge: ForgeKind | undefined,
  roleModels: readonly string[] | undefined,
  checked?: WizardChecks,
): Promise<InitWizardContext> {
  const text = await readFactoryConfigText(root)
  let current: InitAnswers | undefined
  if (await pathPresent(factoryConfigPath(root))) {
    current = currentAnswers(text)
  }
  return {
    remoteForge,
    roleModels,
    current,
    guideExists: await guidePresent(root),
    check: async (answers) => {
      const check = await checkAnswers(
        { root, text, remoteForge },
        answers,
        checked?.credentials ?? keychainSetup(),
      )
      if (checked !== undefined) {
        checked.last = check
      }
      return check
    },
  }
}

/**
 * The answers the settings are written from: those stated as flags, laid over what the settings say,
 * else the wizard's when a dialog can ask, else none, which leaves the settings as they are.
 * @throws {Error} A refusal when the wizard was dismissed, so nothing is changed.
 */
async function answersFor(
  root: string,
  remoteForge: ForgeKind | undefined,
  options: InitOptions,
): Promise<InitAnswered> {
  const stated = options.answers ?? {}
  const { wizard } = options
  if (Object.keys(stated).length > 0) {
    const current = currentAnswers(await readFactoryConfigText(root))
    return { answers: overCurrent(current, stated), stated: true }
  }
  if (wizard === undefined) {
    return { answers: {}, stated: false }
  }
  const checked: WizardChecks = { credentials: wizard.credentials }
  const answers = await runInitWizard(
    wizard.ask,
    wizard.signal,
    await wizardContext(root, remoteForge, wizard.roleModels, checked),
  )
  if (answers === undefined) {
    throw new Error(refusalOf("the setup was dismissed, so nothing was changed"))
  }
  return { answers, check: checked.last, stated: false }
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

export type { InitAnswered, InitOptions, InitWizardPort, WizardChecks }
export { answersFor, PLAN_GUIDE_FILE, remoteForgeOf, saveSettings, wizardContext }

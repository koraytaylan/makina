/**
 * What `/makina-init` is told beyond its folder, and how its answers come about: stated as flags, which
 * change only what they state, or asked for in a wizard whenever a dialog can ask, which offers what
 * the settings already say as its defaults; then checked against the services they name and written to
 * the local settings file, which Git ignores, so the settings are never a commit.
 */
import { join } from "node:path"
import {
  factoryConfigPath,
  parseToml,
  readFactoryConfigText,
  writeFactoryConfigText,
} from "./config.ts"
import { editedConfig } from "./configEdit.ts"
import { editedInitSettings } from "./configInitEdit.ts"
import { errorMessage, refusalOf } from "./errorMessage.ts"
import { BASE_BRANCH_KEY } from "./externalKeys.ts"
import { pathPresent } from "./fsPath.ts"
import { git } from "./git.ts"
import { LOCAL_FACTORY_SETTINGS } from "./gitStatus.ts"
import { answerFlag, type InitAnswers, SETUP_FLAG } from "./initAnswers.ts"
import { type CredentialSetup, keychainSetup } from "./initCredentials.ts"
import { currentAnswers, otherCurrentAnswers } from "./initCurrent.ts"
import { checkInitSettings } from "./initVerify.ts"
import { runInitWizard } from "./initWizard.ts"
import type { InitAsk, InitCheck, InitWizardContext } from "./initWizardAsk.ts"
import { carriedAnswers } from "./initWizardRerun.ts"
import { plansDirPath } from "./planPaths.ts"
import { isPlainRecord } from "./record.ts"
import { forgeOfHost, parseRemoteUrl } from "./remoteRepository.ts"
import type { ForgeKind } from "./types.ts"

/** The file the plan guide is scaffolded as, inside the plan records directory. */
const PLAN_GUIDE_FILE = "README.md"

/** The dialog a host asks the setup wizard through, when it can ask. */
interface InitWizardPort {
  readonly ask: InitAsk
  readonly signal: AbortSignal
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
  /** The answers are a whole setup, as a wizard gives them, stating the source and the delivery: what they do not state is not kept from the settings. */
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

/** What a check says of answers no settings can hold, before the reason. */
const SETTINGS_PROOF_REFUSAL = "the settings cannot be proven"

/** Whether the plan guide is in the repository already. */
function guidePresent(root: string): Promise<boolean> {
  return pathPresent(join(plansDirPath(root), PLAN_GUIDE_FILE))
}

/** The delivery remote named in `text`, when `.makina/factory.toml` sets one. */
function configuredDeliveryRemote(text: string): string | undefined {
  let raw: Record<string, unknown>
  try {
    raw = parseToml(text)
  } catch {
    return undefined
  }
  if (isPlainRecord(raw.delivery) && typeof raw.delivery.remote === "string") {
    return raw.delivery.remote
  }
  return undefined
}

/** The forge the repository's delivery remote (or `origin`) is on, when its host names one. */
async function remoteForgeOf(root: string, remote = "origin"): Promise<ForgeKind | undefined> {
  let target = remote
  if (target === "") {
    target = "origin"
  }
  const result = await git(root, ["remote", "get-url", target])
  if (result.code !== 0) {
    return undefined
  }
  const repository = parseRemoteUrl(result.stdout.trim())
  if (repository === undefined) {
    return undefined
  }
  return forgeOfHost(repository.host)
}

/** The forge for `options`'s stated or configured delivery remote. */
async function remoteForgeFor(root: string, options: InitOptions): Promise<ForgeKind | undefined> {
  let remote = options.answers?.remote
  if (remote === undefined && options.setup !== true) {
    remote = configuredDeliveryRemote(await readFactoryConfigText(root))
  }
  return remoteForgeOf(root, remote)
}

/**
 * What the flags state, laid over what the settings already say: a source or delivery the flags do
 * not change is kept whole, so `--concurrency 4` alone leaves Jira and its query as they are, and
 * another forge alone keeps the request's remote and draft setting.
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
  } else if (stated.delivery === undefined) {
    // Another forge alone moves the request there, from the same remote and as a draft or not as before.
    kept.push({ delivery: current.delivery, remote: current.remote, draft: current.draft })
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
  checked?: WizardChecks,
): Promise<InitWizardContext> {
  const text = await readFactoryConfigText(root)
  let current: InitAnswers | undefined
  if (await pathPresent(factoryConfigPath(root))) {
    current = currentAnswers(text)
  }
  return {
    remoteForge,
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

/** The answers a whole setup must state, since what it does not state is not kept from the settings. */
const WHOLE_SETUP_ANSWERS = ["source", "delivery"] as const

/**
 * The answers of a whole setup, as stated.
 * @throws {Error} A refusal naming the flags a whole setup needs and the answers do not state.
 */
function wholeSetup(stated: InitAnswers): InitAnswers {
  const missing = WHOLE_SETUP_ANSWERS.filter((key) => stated[key] === undefined).map(answerFlag)
  if (missing.length > 0) {
    throw new Error(
      refusalOf(
        `--${SETUP_FLAG} needs ${missing.join(" and ")}: a whole setup states where work comes from and how a finished plan is delivered`,
      ),
    )
  }
  return stated
}

/**
 * The answers the settings are written from: a whole setup's as stated, else those stated as flags,
 * laid over what the settings say, else the wizard's when a dialog can ask, else none, which leaves
 * the settings as they are.
 * @throws {Error} A refusal when a whole setup lacks the source or the delivery, or the wizard was
 * dismissed, so nothing is changed.
 */
async function answersFor(
  root: string,
  remoteForge: ForgeKind | undefined,
  options: InitOptions,
): Promise<InitAnswered> {
  const stated = options.answers ?? {}
  const { wizard } = options
  if (options.setup === true) {
    return { answers: wholeSetup(stated), stated: true }
  }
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
    await wizardContext(root, remoteForge, checked),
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
    let outcome = `kept as they are in ${LOCAL_FACTORY_SETTINGS}`
    if (edited !== text) {
      outcome = `written to ${LOCAL_FACTORY_SETTINGS}`
    }
    text = edited
    report += ` Settings ${outcome}: work from ${config.source?.kind ?? "plans"}, delivery ${config.delivery?.kind ?? "local"}.`
  }
  if (text !== original) {
    await writeFactoryConfigText(root, text)
  }
  return report
}

export type { InitAnswered, InitOptions, InitWizardPort, WizardChecks }
export {
  answersFor,
  configuredDeliveryRemote,
  guidePresent,
  PLAN_GUIDE_FILE,
  remoteForgeFor,
  remoteForgeOf,
  saveSettings,
  wizardContext,
}

/**
 * The check `/makina-init` makes of the settings it is about to write, or of those a rerun keeps:
 * each service they name is reached once with its token, as a run would, so a variable that is not
 * set, a token the service refuses, a Jira query it rejects or a repository it does not know is
 * said now and not at the first run. It only reads; nothing is posted, marked or written.
 */
import { INIT_COMMAND_TEXT } from "./commandText.ts"
import { countOf } from "./countText.ts"
import { withoutRemoteUrls } from "./deliveryFaults.ts"
import { errorMessage, refusalOf, refusalReason } from "./errorMessage.ts"
import { pathPresent } from "./fsPath.ts"
import { SKIP_CHECK_FLAG } from "./initAnswers.ts"
import type { CredentialSetup } from "./initCredentials.ts"
import type { InitCheck } from "./initWizardAsk.ts"
import { MissingKeychainTokenError } from "./keychainMissingError.ts"
import { deliveryService, type ServiceInputs, workSourceOf } from "./services.ts"
import { sourceSelection } from "./sourceSelection.ts"
import type { FactoryConfig } from "./types.ts"

/** The most item keys a line of the check names; the rest are counted. */
const MAX_CHECKED_KEYS = 5

/** The branch the delivery check looks for an open request of, which no run opens. */
const CHECK_BRANCH = "makina-check"

/** The longest one service's reach may take, for a caller that has no abort signal of its own. */
const INIT_CHECK_TIMEOUT_MS = 60_000

/** The reason a refusal gives, or the plain message of any other failure. */
function reasonOf(error: unknown): string {
  return refusalReason(errorMessage(error))
}

/** What the check does when a token is missing from the keychain: how it is provided, and what it said of providing it. */
interface TokenProvision {
  readonly credentials: CredentialSetup | undefined
  readonly notes: string[]
}

/** How many times a build of a service is tried again after a token it lacked was stored. */
const MAX_PROVISIONS = 2

/** The deadline of one service's reach: the caller's signal, else a fresh one, begun once any prompt is answered. */
function reachSignal(signal: AbortSignal | undefined): AbortSignal {
  return signal ?? AbortSignal.timeout(INIT_CHECK_TIMEOUT_MS)
}

/**
 * The result of `work`, after providing a keychain token it lacked and trying again, when the check
 * can provide one; otherwise, or when nothing was stored, the refusal as `work` gave it.
 */
async function provisioned<T>(
  work: () => Promise<T>,
  provision: TokenProvision,
  left = MAX_PROVISIONS,
): Promise<T> {
  try {
    return await work()
  } catch (error) {
    if (
      left === 0 ||
      provision.credentials === undefined ||
      !(error instanceof MissingKeychainTokenError)
    ) {
      throw error
    }
    const note = await provision.credentials.provide(error)
    if (note === undefined) {
      throw error
    }
    provision.notes.push(note)
    return await provisioned(work, provision, left - 1)
  }
}

/** Whether `source` derives its repository or project from a Git remote when none is configured. */
function sourceNeedsRepositoryRemote(inputs: ServiceInputs): boolean {
  const { config } = inputs
  const kind = config.source?.kind
  if (kind === "github") {
    return config.github?.repository === undefined
  }
  if (kind === "gitlab") {
    return config.gitlab?.project === undefined
  }
  if (kind === "azure") {
    return config.azure?.project === undefined
  }
  return false
}

/** The line of the work source: what it selects now, or why it could not be read. */
async function sourceLine(
  inputs: ServiceInputs,
  signal: AbortSignal | undefined,
  provision: TokenProvision,
  deferRemote = false,
): Promise<{ ok: boolean; line: string } | undefined> {
  const { source } = inputs.config
  if (source === undefined) {
    return undefined
  }
  if (sourceNeedsRepositoryRemote(inputs) && !(await pathPresent(inputs.root))) {
    if (deferRemote) {
      return undefined
    }
    return {
      ok: false,
      line: `Work source ${source.kind} cannot be read: ${inputs.root} does not exist yet.`,
    }
  }
  try {
    const tracker = await provisioned(() => workSourceOf(inputs), provision)
    const items = (await tracker?.items(reachSignal(signal), { includeParts: false })) ?? []
    const keys = items.slice(0, MAX_CHECKED_KEYS).map((item) => item.key)
    const more = items.length - keys.length
    let named = ""
    if (keys.length > 0) {
      named = `: ${keys.join(", ")}`
      if (more > 0) {
        named += ` and ${more} more`
      }
    }
    return {
      ok: true,
      line: `${tracker?.name ?? source.kind} answered: ${sourceSelection(inputs.config)} selects ${countOf(items.length, "item")} now${named}.`,
    }
  } catch (error) {
    return { ok: false, line: `Work source ${source.kind} cannot be read: ${reasonOf(error)}.` }
  }
}

/** The line of the delivery: whether the forge answers for the repository with the token. */
async function deliveryLine(
  inputs: ServiceInputs,
  signal: AbortSignal | undefined,
  provision: TokenProvision,
  deferRemote = false,
): Promise<{ ok: boolean; line: string } | undefined> {
  const { delivery } = inputs.config
  if (delivery === undefined) {
    return undefined
  }
  if (!(await pathPresent(inputs.root))) {
    if (deferRemote) {
      return undefined
    }
    return {
      ok: false,
      line: `Delivery as a request cannot be reached: ${inputs.root} does not exist yet.`,
    }
  }
  try {
    const { forge } = await provisioned(() => deliveryService(inputs), provision)
    await forge.findRequest(CHECK_BRANCH, reachSignal(signal))
    return {
      ok: true,
      line: `${forge.name} answered: its ${forge.requestNoun}s of the repository on the remote ${delivery.remote} can be read with the token.`,
    }
  } catch (error) {
    const reason = withoutRemoteUrls(reasonOf(error), { remote: delivery.remote, urls: [] })
    return { ok: false, line: `Delivery as a request cannot be reached: ${reason}.` }
  }
}

/**
 * Reach every service the settings in `inputs` name, once. The check passes when each answered; the
 * lines say what each did, in words that never quote a token. Given `credentials`, a keychain token a
 * service lacks is asked for and stored first, and the line says so.
 */
async function checkInitSettings(
  inputs: ServiceInputs,
  signal?: AbortSignal,
  credentials?: CredentialSetup,
  options?: { readonly deferRemote?: boolean },
): Promise<InitCheck> {
  const deferRemote = options?.deferRemote ?? false
  const provision: TokenProvision = { credentials, notes: [] }
  const results = [
    await sourceLine(inputs, signal, provision, deferRemote),
    await deliveryLine(inputs, signal, provision, deferRemote),
  ].filter((result) => result !== undefined)
  return {
    ok: results.every((result) => result.ok),
    lines: [...provision.notes, ...results.map((result) => result.line)],
  }
}

type InitCheckOutcome =
  | { readonly kind: "skipped" }
  | { readonly kind: "deferred"; readonly check: InitCheck }
  | { readonly kind: "ran"; readonly check: InitCheck }

/** Resolve the init service check outcome before creating a new folder or saving settings. */
async function checkedSettings(input: {
  root: string
  config: FactoryConfig
  check?: InitCheck | undefined
  stated: boolean
  skipCheck: boolean | undefined
  present: boolean
}): Promise<InitCheckOutcome> {
  const { root, config, stated, skipCheck, present } = input
  if (skipCheck === true) {
    return { kind: "skipped" }
  }
  const remoteDeferred =
    !present &&
    input.check === undefined &&
    (sourceNeedsRepositoryRemote({ root, config }) || config.delivery?.kind === "pull_request")
  const check =
    input.check ??
    (await checkInitSettings({ root, config }, undefined, undefined, { deferRemote: !present }))
  if (!check.ok && stated) {
    throw new Error(
      refusalOf(
        `${check.lines.join(" ")} Nothing was changed; fix that and run /${INIT_COMMAND_TEXT.name} again, or add --${SKIP_CHECK_FLAG} to save the settings as they are.`,
      ),
    )
  }
  if (remoteDeferred) {
    return { kind: "deferred", check }
  }
  return { kind: "ran", check }
}

/** Format the init check summary for the command report, distinguishing skipped, deferred, passed, and failed checks. */
function checkReport(outcome: InitCheckOutcome): string {
  if (outcome.kind === "skipped") {
    return ` Check skipped: the services were not reached (--${SKIP_CHECK_FLAG}).`
  }
  const { check } = outcome
  if (outcome.kind === "deferred") {
    if (check.lines.length === 0) {
      return " Check deferred: remote service checks wait until the folder has a Git remote."
    }
    if (check.ok) {
      return ` Check passed: ${check.lines.join(" ")} Remote service checks deferred until the folder has a Git remote.`
    }
    return ` Check failed: ${check.lines.join(" ")} Remote service checks deferred until the folder has a Git remote. The settings were kept as given; fix that and run /${INIT_COMMAND_TEXT.name} again.`
  }
  if (check.lines.length === 0) {
    return ""
  }
  if (check.ok) {
    return ` Check passed: ${check.lines.join(" ")}`
  }
  return ` Check failed: ${check.lines.join(" ")} The settings were kept as given; fix that and run /${INIT_COMMAND_TEXT.name} again.`
}

export { checkedSettings, checkInitSettings, checkReport, sourceNeedsRepositoryRemote }

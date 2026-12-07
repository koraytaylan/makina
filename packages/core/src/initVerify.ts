/**
 * The check `/makina-init` makes of the settings it is about to write, or of those a rerun keeps:
 * each service they name is reached once with its token, as a run would, so a variable that is not
 * set, a token the service refuses, a Jira query it rejects or a repository it does not know is
 * said now and not at the first run. It only reads; nothing is posted, marked or written.
 */
import { countOf } from "./countText.ts"
import { withoutRemoteUrls } from "./deliveryFaults.ts"
import { errorMessage, refusalReason } from "./errorMessage.ts"
import type { InitCheck } from "./initWizardAsk.ts"
import { deliveryService, type ServiceInputs, workSourceOf } from "./services.ts"
import { sourceSelection } from "./sourceSelection.ts"

/** The most item keys a line of the check names; the rest are counted. */
const MAX_CHECKED_KEYS = 5

/** The branch the delivery check looks for an open request of, which no run opens. */
const CHECK_BRANCH = "makina-check"

/** The longest the whole check may take, for a caller that has no abort signal of its own. */
const INIT_CHECK_TIMEOUT_MS = 60_000

/** The reason a refusal gives, or the plain message of any other failure. */
function reasonOf(error: unknown): string {
  return refusalReason(errorMessage(error))
}

/** The line of the work source: what it selects now, or why it could not be read. */
async function sourceLine(
  inputs: ServiceInputs,
  signal: AbortSignal,
): Promise<{ ok: boolean; line: string } | undefined> {
  const { source } = inputs.config
  if (source === undefined) {
    return undefined
  }
  try {
    const tracker = await workSourceOf(inputs)
    const items = (await tracker?.items(signal)) ?? []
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
  signal: AbortSignal,
): Promise<{ ok: boolean; line: string } | undefined> {
  const { delivery } = inputs.config
  if (delivery === undefined) {
    return undefined
  }
  try {
    const { forge } = await deliveryService(inputs)
    await forge.findRequest(CHECK_BRANCH, signal)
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
 * lines say what each did, in words that never quote a token.
 */
async function checkInitSettings(
  inputs: ServiceInputs,
  signal: AbortSignal = AbortSignal.timeout(INIT_CHECK_TIMEOUT_MS),
): Promise<InitCheck> {
  const results = [await sourceLine(inputs, signal), await deliveryLine(inputs, signal)].filter(
    (result) => result !== undefined,
  )
  return { ok: results.every((result) => result.ok), lines: results.map((result) => result.line) }
}

export { checkInitSettings, INIT_CHECK_TIMEOUT_MS }

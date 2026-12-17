/**
 * The causes a delivery fault is stopped with: the step that failed, what happened in plain words
 * and what a person can do, with every remote URL replaced by the remote's name.
 */
import { DeliveryFaultError } from "./deliveryFaultError.ts"
import { errorMessage, refusalReason } from "./errorMessage.ts"
import { shortOid } from "./git.ts"
import { HttpRequestError } from "./httpRequestError.ts"
import { PushRejectedError } from "./pushRejectedError.ts"
import { redactUrlCredentials } from "./remoteRepository.ts"

/** The steps of a delivery that reach outside the machine. */
type DeliveryStep = "service" | "fetch" | "push" | "request" | "check" | "comment"

/** What a fault's words name: the remote, its URLs to hide, and what the step worked on. */
interface FaultScene {
  /** The remote's name in the settings, which stands in for its URLs. */
  readonly remote: string
  /** The URLs the remote is reached at; they may embed a credential, so none is ever shown. */
  readonly urls: readonly string[]
  readonly baseBranch: string
  /** The remote branch the plan is pushed to. */
  readonly branch: string
  /** The commit pushed. */
  readonly commit: string
  /** The forge's name and what it calls a request, once the forge is known. */
  readonly forge?: { readonly name: string; readonly noun: string; readonly settings: string }
}

/** A URL with a scheme, anywhere in a text, up to the first space or quote. */
const SCHEME_URL_IN_TEXT = /[a-z][a-z0-9+.-]*:\/\/[^\s'"<>]+/giu

/** A `file:` URL's path, after its host and any credential (which a WHATWG parser refuses). */
const FILE_URL_PATH = /^file:\/\/[^/]*(?<path>\/.+)$/iu

/** The HTTP status of a request without valid credentials. */
const UNAUTHORIZED_STATUS = 401

/** The HTTP status of a request the credentials do not permit. */
const FORBIDDEN_STATUS = 403

/** HTTP statuses that say the forge does not accept the token for this repository. */
const TOKEN_REFUSED_STATUSES: ReadonlySet<number> = new Set([UNAUTHORIZED_STATUS, FORBIDDEN_STATUS])

/** The path of a `file:` URL, which Git names in its own messages; empty for any other URL. */
function localPath(url: string): string {
  const path = FILE_URL_PATH.exec(url)?.groups?.path ?? ""
  if (path === "") {
    return ""
  }
  try {
    return decodeURIComponent(path)
  } catch {
    return path
  }
}

/**
 * `text` with every URL of the remote, raw or redacted, and any other URL in it replaced by the
 * remote's name, so a credential, a host or a path of the remote never reaches a person.
 */
function withoutRemoteUrls(text: string, scene: Pick<FaultScene, "remote" | "urls">): string {
  const name = `the remote ${scene.remote}`
  const spelled = scene.urls
    .flatMap((url) => [url, redactUrlCredentials(url), localPath(url)])
    .filter((url) => url !== "")
    .toSorted((left, right) => right.length - left.length)
  const named = spelled.reduce((current, url) => current.split(url).join(name), text)
  return named.replaceAll(SCHEME_URL_IN_TEXT, () => name)
}

/** What a person can do about a forge that answered with an error. */
function requestAdvice(error: unknown, scene: FaultScene): string {
  const { forge } = scene
  if (forge === undefined) {
    return "run the plan again once the forge answers"
  }
  if (error instanceof HttpRequestError && TOKEN_REFUSED_STATUSES.has(error.status ?? 0)) {
    return `check that the token the [${forge.settings}] table gives is valid and may open ${forge.noun}s on the repository, then run the plan again`
  }
  return `run the plan again once ${forge.name} answers`
}

/** The step a fault happened in, as its cause opens. */
function stepPhrase(step: DeliveryStep, scene: FaultScene): string {
  switch (step) {
    case "service":
      return "the delivery could not reach its forge"
    case "fetch":
      return `the fetch of ${scene.baseBranch} from the remote ${scene.remote} failed`
    case "push":
      return `the push of ${shortOid(scene.commit)} to the branch ${scene.branch} on the remote ${scene.remote} failed`
    case "check":
      return `the ${scene.forge?.noun ?? "request"} for ${scene.branch} could not be checked on ${scene.forge?.name ?? "the forge"}`
    case "comment":
      return `the comment on the ${scene.forge?.noun ?? "request"} for ${scene.branch} could not be posted on ${scene.forge?.name ?? "the forge"}`
    default:
      return `the ${scene.forge?.noun ?? "request"} for ${scene.branch} could not be opened on ${scene.forge?.name ?? "the forge"}`
  }
}

/** What a person can do after a fault in `step`; a service refusal already says it. */
function stepAdvice(step: DeliveryStep, error: unknown, scene: FaultScene): string | undefined {
  switch (step) {
    case "service":
      return undefined
    case "fetch":
      return `check that the remote ${scene.remote} exists, holds the branch ${scene.baseBranch} and that Git can fetch from it without a prompt`
    case "push":
      if (error instanceof PushRejectedError) {
        if (error.reason === "stale") {
          return `check whether ${scene.branch} was moved or deleted before resuming the plan`
        }
        return `the branch ${scene.branch} on the remote ${scene.remote} holds commits this run did not make; move them off that branch or remove it on the remote, then run the plan again`
      }
      return `check that Git can push to the remote ${scene.remote} without a prompt; the forge token authorizes API calls only`
    default:
      return requestAdvice(error, scene)
  }
}

/** The stop cause of a fault in `step`: the step, what happened, and what a person can do. */
function deliveryFaultCause(step: DeliveryStep, error: unknown, scene: FaultScene): string {
  const detail = withoutRemoteUrls(refusalReason(errorMessage(error)), scene)
  const advice = stepAdvice(step, error, scene)
  return [`${stepPhrase(step, scene)}: ${detail}`, advice].filter((part) => part).join("; ")
}

/**
 * Run one step of a delivery; whatever it throws becomes a {@link DeliveryFaultError} naming the
 * step, its cause kept so a stop's own abort is still recognised as the stop's fallout.
 */
async function deliveryStep<T>(
  step: DeliveryStep,
  scene: FaultScene,
  work: () => Promise<T>,
): Promise<T> {
  try {
    return await work()
  } catch (error) {
    throw new DeliveryFaultError(deliveryFaultCause(step, error, scene), { cause: error })
  }
}

export type { DeliveryStep, FaultScene }
export { deliveryFaultCause, deliveryStep, withoutRemoteUrls }

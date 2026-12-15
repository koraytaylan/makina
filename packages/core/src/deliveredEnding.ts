/**
 * What a delivered run means to whoever waits on it: a run that rests in `review` is neither
 * landed nor unfinished, and with request delivery it holds the one place in flight, so auto
 * mode ends after it instead of starting another plan.
 */
import { loadCheckpoint } from "./checkpoint.ts"
import { IMPLEMENT_COMMAND_NAME } from "./commandText.ts"
import { errorMessage } from "./errorMessage.ts"
import type { Log, RunEnding } from "./pluginContract.ts"

/** How auto mode ends after a delivery: the plan in review and its request's URL, when readable. */
interface DeliveredAutoEnd {
  readonly kind: "delivered"
  readonly slug: string
  readonly url?: string
}

/**
 * How a run that settled with a report ended: `delivered` when its checkpoint rests in review,
 * `landed` otherwise. An unreadable checkpoint is logged and answered as `landed`, the answer a
 * settled report had before request delivery.
 */
async function settledRunEnding(root: string, slug: string, log: Log): Promise<RunEnding> {
  try {
    if ((await loadCheckpoint(root, slug))?.phase === "review") {
      return "delivered"
    }
  } catch (error) {
    log(`makina could not read how ${slug}'s run ended: ${errorMessage(error)}`)
  }
  return "landed"
}

/** Auto mode's end after `slug` was delivered, with its request's URL when the checkpoint has it. */
async function deliveredAutoEnd(root: string, slug: string, log: Log): Promise<DeliveredAutoEnd> {
  try {
    const url = (await loadCheckpoint(root, slug))?.delivery?.url
    if (url !== undefined) {
      return { kind: "delivered", slug, url }
    }
  } catch (error) {
    log(`makina auto mode could not read ${slug}'s request: ${errorMessage(error)}`)
  }
  return { kind: "delivered", slug }
}

/**
 * The one notice auto mode ends with after a delivery: the request's URL, that auto mode starts
 * nothing more while it is open, and the command that looks at it once it is merged.
 */
function autoDeliveredNotice(end: DeliveredAutoEnd, runs: string): string {
  let at = ""
  if (end.url !== undefined) {
    at = ` at ${end.url}`
  }
  return `Makina auto mode ended: ${end.slug} is in review${at} after ${runs} attempted. With request delivery one plan is in flight at a time, so auto mode starts nothing more while that request is open; once it is merged, /${IMPLEMENT_COMMAND_NAME} ${end.slug} looks at the request and lands the plan.`
}

/**
 * How auto mode ended: no plan is left, the provider halted it at `slug`, `slug` was delivered
 * and its request holds the one place in flight, a person stopped it, or the plugin unloaded.
 */
type AutoModeEnd =
  | { readonly kind: "busy"; readonly slug: string; readonly reason: string }
  | { readonly kind: "finished" }
  | { readonly kind: "interrupted" }
  | { readonly kind: "stopped" }
  | { readonly kind: "halted"; readonly slug: string }
  | DeliveredAutoEnd

/** The end a run's `ending` puts to auto mode, or undefined when the mode carries on. */
function endAfter(
  log: Log,
  root: string,
  run: { readonly slug: string; readonly ending: RunEnding },
): Promise<AutoModeEnd | undefined> {
  if (run.ending === "halted") {
    return Promise.resolve({ kind: "halted", slug: run.slug })
  }
  if (run.ending === "delivered") {
    return deliveredAutoEnd(root, run.slug, log)
  }
  return Promise.resolve(undefined)
}

export type { AutoModeEnd, DeliveredAutoEnd }
export { autoDeliveredNotice, endAfter, settledRunEnding }

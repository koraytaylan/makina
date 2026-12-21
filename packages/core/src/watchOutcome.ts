/**
 * How a watch, or the run of one tracker item, ends: the notice its conversation gets and, where it
 * ended without what it was asked, what stays on the Now view until the next watch starts. Keeping
 * that never changes the watch.
 */
import { IMPLEMENT_COMMAND_NAME, WATCH_COMMAND_TEXT } from "./commandText.ts"
import { countOf } from "./countText.ts"
import { errorMessage } from "./errorMessage.ts"
import { startOperation } from "./operation.ts"
import type { OperationOutcome } from "./operationCards.ts"
import { operationLive, readOperations } from "./operationRecords.ts"
import { ITEM_RUN_OPERATION, type OperationRetry, WATCH_OPERATION } from "./operationShape.ts"
import type { Log } from "./pluginContract.ts"
import type { WatchSession } from "./watchSession.ts"
import { removeWorkCard } from "./workCards.ts"

/**
 * How a watch ended: a person stopped it, the plugin unloaded, the provider halted `slug`, or it
 * failed on `cause` outside a step, where no wait could take the failure.
 */
type WatchEnd =
  | { readonly kind: "stopped" }
  | { readonly kind: "ended"; readonly notice: string; readonly done?: true }
  | { readonly kind: "unloaded" }
  | { readonly kind: "halted"; readonly slug: string }
  | { readonly kind: "failed"; readonly cause: string }

/** Keep on the view of `root` how the watch, or the run of `item`, ended. */
async function keepWatchEnd(
  root: string,
  item: string | undefined,
  outcome: OperationOutcome,
  log: Log,
): Promise<void> {
  let name = WATCH_OPERATION
  let title = "The watch"
  if (item !== undefined) {
    name = ITEM_RUN_OPERATION
    title = `Item ${item}`
  }
  try {
    const operation = await startOperation(
      root,
      {
        name,
        running: "Watching",
        title,
        note: "It ended.",
        stoppable: false,
        ...(item !== undefined && { item }),
      },
      log,
    )
    await operation.settle(outcome)
  } catch (error) {
    log(`could not keep how the ${name.toLowerCase()} ended: ${errorMessage(error)}`)
  }
}

/** Remove what earlier watches left on the view of `root`; a new one says its own. */
async function clearWatchEnds(root: string, log: Log): Promise<void> {
  try {
    const ended = (await readOperations(root)).filter(
      (card) =>
        !operationLive(card) &&
        (card.operation.name === WATCH_OPERATION || card.operation.name === ITEM_RUN_OPERATION),
    )
    await Promise.all(ended.map((card) => removeWorkCard(root, card.id)))
  } catch (error) {
    log(`could not remove how an earlier watch ended: ${errorMessage(error)}`)
  }
}

/** What starts the watch, or the run of its item, again from the view. */
function restartAction(item: string | undefined): OperationRetry {
  if (item !== undefined) {
    return { kind: "start", label: "run it again", target: item }
  }
  return { kind: "watch", label: "start the watch again", target: "watch" }
}

/**
 * What stays on the view of how the watch ended: nothing when a person stopped it, a reload keeps it
 * or the run of its item did what it was asked.
 */
function endOutcome(watch: WatchSession, end: WatchEnd): OperationOutcome | undefined {
  const retry = restartAction(watch.item)
  if (end.kind === "ended") {
    if (end.done) {
      return undefined
    }
    return { state: "action", summary: end.notice, retry }
  }
  if (end.kind === "failed") {
    return {
      state: "failed",
      cause: end.cause,
      summary: `It ended on an unexpected failure: ${end.cause}`,
      retry,
    }
  }
  if (end.kind === "halted") {
    return {
      state: "failed",
      cause: `The provider rejected the automatic repair of ${end.slug} permanently, for example an exhausted credit balance.`,
      summary: `Resolve the provider problem, then run ${restartCommand(watch)} again.`,
      retry,
    }
  }
}

/** The command that starts a run again: `/makina-watch`, or `/makina-implement <item>` for a run scoped to one item. */
function restartCommand(watch: WatchSession): string {
  if (watch.item !== undefined) {
    return `/${IMPLEMENT_COMMAND_NAME} ${watch.item}`
  }
  return `/${WATCH_COMMAND_TEXT.name}`
}

/** The one notice a watch ends with, naming what it was doing. */
function endNotice(watch: WatchSession, end: WatchEnd): string {
  const doing = watch.activity.now
  const attempted = countOf(watch.attempted.size, "plan")
  const { name } = watch
  if (end.kind === "ended") {
    return end.notice
  }
  if (end.kind === "stopped") {
    return `${name} stopped after ${attempted} attempted; it will not resume. When stopped: ${doing}. ${restartCommand(watch)} starts it again.`
  }
  if (end.kind === "unloaded") {
    return `${name} was interrupted by a host plugin reload; the next load resumes it in this conversation. When interrupted: ${doing}.`
  }
  if (end.kind === "failed") {
    return `${name} ended on an unexpected failure: ${end.cause}. It is off; ${restartCommand(watch)} starts it again. When it failed: ${doing}.`
  }
  return `${name} ended: the provider rejected the automatic repair of ${end.slug} permanently (for example an exhausted credit balance), so every other plan would fail the same way. Resolve the provider problem, then run ${restartCommand(watch)} or /${IMPLEMENT_COMMAND_NAME} again.`
}

export type { WatchEnd }
export { clearWatchEnds, endNotice, endOutcome, keepWatchEnd }

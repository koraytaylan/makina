/**
 * The tracker's items the Now view lists as waiting for the watch: those no step is working on,
 * which only the watch (or a person naming the item) takes further, and the open items
 * nobody took yet. Each row says what happens to its item and offers the action when one exists.
 */
import { closeFailureText, intakeRetryTime } from "./intakeText.ts"
import { NOW_NOTE_CHARACTERS, NOW_TITLE_CHARACTERS } from "./nowViewBounds.ts"
import type { NowContext } from "./nowViewContext.ts"
import type { NowIntake } from "./nowViewInputs.ts"
import { itemLabel, oneLine } from "./nowViewText.ts"
import type { NowAction, NowRow } from "./nowViewTypes.ts"
import type { TrackerDestination } from "./workSource.ts"

/** What each kind of item between steps is waiting for, as the row's note says it. */
const INTERRUPTED_NOTE = "its reading was interrupted"
const UNRECORDED_NOTE = "its approval is not recorded yet"
const UNCLOSED_NOTE = "implemented, not closed yet"

/** What a row of an item between steps says it waits for, by who may take it further. */
const WATCH_QUEUE = "in the watch queue"
const NOTHING_TAKES = "nothing takes it while the watch is off"
const WAITS_FOR_STOP = "it waits for the watch or auto mode to stop"
const INTAKE_QUEUE_BLOCKED = "the watch's intake queue cannot be read in full"

/** `#128 Title`, bounded, as the rows of items name them. */
function itemRowLabel(key: string, title: string): string {
  return oneLine(`${itemLabel(key)} ${title}`, NOW_TITLE_CHARACTERS)
}

function itemAction(
  item: string,
  destination: TrackerDestination,
  label: string,
  primary = false,
): NowAction {
  return { kind: "item", label, primary, item, destination }
}

/** Why the record of an item no step works on is waiting, or undefined while a step does work on it. */
function betweenSteps(ctx: NowContext, record: NowIntake): string | undefined {
  const { plans, state, branch } = record
  // The block of the intake step, or of the reading, says what happens to it.
  if (ctx.working.has(record.key)) {
    return undefined
  }
  if (record.partsRetry !== undefined) {
    return oneLine(`deferred. ${record.partsRetry.cause}`, NOW_NOTE_CHARACTERS)
  }
  if (record.approvalRetry !== undefined) {
    return oneLine(`approval refused. ${record.approvalRetry.cause}`, NOW_NOTE_CHARACTERS)
  }
  if (record.closeRetry !== undefined) {
    return oneLine(closeFailureText(record.closeRetry), NOW_NOTE_CHARACTERS)
  }
  if (state === "planning" && !ctx.readings.has(record.key)) {
    return INTERRUPTED_NOTE
  }
  if (
    state === "ready" &&
    branch !== undefined &&
    !ctx.inputs.plans.some((plan) => plan.staged && plan.planningBranch === branch)
  ) {
    return UNRECORDED_NOTE
  }
  if (state === "approved" && plans !== undefined && plans.length > 0) {
    const complete = plans.every(
      (slug) => ctx.inputs.plans.find((plan) => plan.slug === slug)?.execution === "complete",
    )
    if (complete && ctx.inputs.settings.skipsTrackerCompletion) {
      return "completion update pending"
    }
    if (complete) {
      return UNCLOSED_NOTE
    }
  }
  return undefined
}

/** The detail and the action of an item between steps: the watch takes it, a person may, or it waits. */
function betweenStepsHow(
  ctx: NowContext,
  { key, destination, approvalRetry, closeRetry, partsRetry }: NowIntake,
): { detail: string; actions: NowAction[] } {
  if (ctx.intakeQueueBlocked) {
    return { detail: INTAKE_QUEUE_BLOCKED, actions: [] }
  }
  if (ctx.watchCovers(key)) {
    const retry = partsRetry ?? closeRetry ?? approvalRetry
    if (retry !== undefined) {
      return { detail: intakeRetryTime(retry), actions: [] }
    }
    return { detail: WATCH_QUEUE, actions: [] }
  }
  if (ctx.itemCommandAllowed) {
    return {
      detail: NOTHING_TAKES,
      actions: [itemAction(key, destination, "continue")],
    }
  }
  return { detail: WAITS_FOR_STOP, actions: [] }
}

/** The items between steps, one row each, which the watch can take further. */
function forWatchRows(ctx: NowContext): NowRow[] {
  const rows: NowRow[] = []
  for (const record of ctx.inputs.intake) {
    const note = betweenSteps(ctx, record)
    if (note !== undefined) {
      const { detail, actions } = betweenStepsHow(ctx, record)
      rows.push({
        id: `for-watch:${record.key}`,
        mark: "waiting",
        label: itemRowLabel(record.key, record.title),
        note,
        detail: oneLine(detail, NOW_NOTE_CHARACTERS),
        item: record.key,
        actions,
      })
    }
  }
  return rows
}

/** What an item nobody took says will happen to it, and the action that takes it now. */
function untakenHow(ctx: NowContext, key: string): { note: string; actions: NowAction[] } {
  const { watch } = ctx.inputs
  if (ctx.watchCovers(key)) {
    return { note: WATCH_QUEUE, actions: [] }
  }
  if (
    (watch.kind === "on" || watch.kind === "resumes") &&
    watch.item !== undefined &&
    watch.item !== key
  ) {
    return { note: "the watch is on another item", actions: [] }
  }
  if (watch.kind === "resumes") {
    return { note: "eligible when the watch resumes", actions: [] }
  }
  const actions: NowAction[] = []
  const destination = ctx.inputs.work?.destination
  if (ctx.itemCommandAllowed && destination !== undefined) {
    actions.push(itemAction(key, destination, "take it"))
  }
  return { note: "start the watch to take it", actions }
}

/** The tracker's open items nobody took yet, each with what happens to it. */
function untakenRows(ctx: NowContext): NowRow[] {
  const { work } = ctx.inputs
  if (ctx.inputs.intakeIncomplete || work?.intakeError !== undefined) {
    return []
  }
  const items =
    work?.available?.items ?? work?.items.filter((item) => item.state === "available") ?? []
  return items.map((item) => {
    const { note, actions } = untakenHow(ctx, item.key)
    return {
      id: `work:${item.key}`,
      mark: "pending",
      label: itemRowLabel(item.key, item.title),
      note,
      item: item.key,
      actions,
    }
  })
}

export { forWatchRows, INTAKE_QUEUE_BLOCKED, itemAction, untakenRows }

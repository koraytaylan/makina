/**
 * The request a delivered plan waits on, as the Now view's rows say it: how it stands, where it
 * merges, what looks at it meanwhile, and the action that looks at it now when nothing else does.
 */

import { IMPLEMENT_COMMAND_NAME } from "./commandText.ts"
import type { DashboardPlan } from "./dashboardTypes.ts"
import { MAX_NOW_URL_CHARACTERS, NOW_NOTE_CHARACTERS } from "./nowViewBounds.ts"
import type { NowContext } from "./nowViewContext.ts"
import type { NowIntake } from "./nowViewInputs.ts"
import { ageText, dotted, oneLine } from "./nowViewText.ts"
import type { NowAction, NowRow } from "./nowViewTypes.ts"

/** What a request waits for, and what the watch does with it, as the detail line says it. */
const WATCH_LANDS_ITEM = "the watch lands it and closes the item"
const WATCH_LANDS_PLAN = "the watch lands the plan"
const NOTHING_LOOKS = "check it here: nothing looks while the watch is off"

/** Whether a feedback round of the plan's delivery is live. */
function roundLive(plan: DashboardPlan): boolean {
  return plan.checkpoint?.delivery?.round !== undefined
}

/** The branch the request merges into. */
function mergeBase(plan: DashboardPlan): string {
  return plan.checkpoint?.baseBranch ?? "the base branch"
}

/** Whether the watch looks at the plan's request: a watch that is on looks at every request in review, scoped or not. */
function watchLooks(ctx: NowContext): boolean {
  return ctx.inputs.watch.kind === "on"
}

/** What merging the request leads to, said for a request nothing is answering. */
function mergeDetail(ctx: NowContext, plan: DashboardPlan, owner: NowIntake | undefined): string {
  if (!watchLooks(ctx)) {
    return `once it is merged into ${mergeBase(plan)}, ${NOTHING_LOOKS}`
  }
  let lands = WATCH_LANDS_PLAN
  if (
    owner !== undefined &&
    ctx.watchCovers(owner.key) &&
    !ctx.intakeQueueBlocked &&
    !ctx.inputs.settings.skipsTrackerCompletion
  ) {
    lands = WATCH_LANDS_ITEM
  }
  return `once it is merged into ${mergeBase(plan)}, ${lands}`
}

/** The dim second line of a request's row. */
function requestDetail(ctx: NowContext, plan: DashboardPlan, owner: NowIntake | undefined): string {
  const closesItem = !ctx.inputs.settings.skipsTrackerCompletion
  if (owner !== undefined && closesItem && watchLooks(ctx) && !ctx.watchCovers(owner.key)) {
    return oneLine(
      `After this watch ends, run /${IMPLEMENT_COMMAND_NAME} ${owner.key} to close the item. The watch follows the merge into ${mergeBase(plan)}.`,
      NOW_NOTE_CHARACTERS,
    )
  }
  if (!roundLive(plan) && plan.execution === "in review") {
    return oneLine(mergeDetail(ctx, plan, owner), NOW_NOTE_CHARACTERS)
  }
  let then = "the plan lands"
  if (owner !== undefined && closesItem && ctx.watchCovers(owner.key) && !ctx.intakeQueueBlocked) {
    then = "the item closes by itself"
  }
  return oneLine(`merges into ${mergeBase(plan)}, then ${then}`, NOW_NOTE_CHARACTERS)
}

/** The action that looks at a request now: offered while it waits and nothing else looks at it. */
function requestActions(ctx: NowContext, plan: DashboardPlan): NowAction[] {
  if (plan.execution !== "in review" || watchLooks(ctx)) {
    return []
  }
  return [{ kind: "check", label: "check it now", primary: false, plan: plan.slug }]
}

/** The address of the request, unless it is too long to keep whole. */
function requestUrl(plan: DashboardPlan): { url?: string } {
  const url = plan.checkpoint?.delivery?.url
  if (url === undefined || url === "" || url.length > MAX_NOW_URL_CHARACTERS) {
    return {}
  }
  return { url }
}

/** The one row of the request a delivered plan waits on: how it stands, its age and where it merges. */
function requestRows(ctx: NowContext, plan: DashboardPlan, owner: NowIntake | undefined): NowRow[] {
  const { checkpoint } = plan
  let state = "awaiting its review"
  if (roundLive(plan)) {
    state = "changes asked"
  }
  let age: string | undefined
  if (checkpoint?.updatedAt !== undefined && plan.execution === "in review") {
    age = ageText(ctx.now, checkpoint.updatedAt)
  }
  let label = "The request"
  if (checkpoint?.delivery !== undefined) {
    label = `Request #${checkpoint.delivery.number}`
  }
  return [
    {
      id: `${plan.slug}/request`,
      mark: "waiting",
      label,
      note: dotted([state, age]),
      detail: requestDetail(ctx, plan, owner),
      plan: plan.slug,
      ...(owner !== undefined && { item: owner.key }),
      ...requestUrl(plan),
      actions: requestActions(ctx, plan),
    },
  ]
}

export { requestActions, requestDetail, requestRows, requestUrl, roundLive }

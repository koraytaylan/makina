/**
 * The quiet lists of the Now view, under its blocks: what also waits for the person, what a person
 * stopped, what waits on others, what is blocked and what is next. Each row names its plan, and its
 * item when it has one, so a press runs on the right work.
 */
import { proposalRepairTarget, runRefusal } from "./dashboardRun.ts"
import type { DashboardPlan } from "./dashboardTypes.ts"
import { offeredPlans, scheduledPlans } from "./modePlanQueue.ts"
import { MAX_NEXT_ITEMS, NOW_NOTE_CHARACTERS, NOW_TITLE_CHARACTERS } from "./nowViewBounds.ts"
import { requestName } from "./nowViewCards.ts"
import type { NowContext, NowDraft } from "./nowViewContext.ts"
import { blockedByExhaustedRetries, needsNextStep } from "./nowViewNext.ts"
import { progressOf } from "./nowViewRail.ts"
import { requestActions, requestDetail, requestUrl } from "./nowViewRequest.ts"
import { stoppedByPerson } from "./nowViewRun.ts"
import { rowsSection } from "./nowViewSections.ts"
import { planScope } from "./nowViewTasks.ts"
import { ageText, dotted, oneLine } from "./nowViewText.ts"
import type { NowAction, NowMark, NowRow, NowSection } from "./nowViewTypes.ts"
import { forWatchRows, untakenRows } from "./nowViewWatch.ts"

/** A plan as a row of a quiet list. */
function planRow(
  ctx: NowContext,
  plan: DashboardPlan,
  shape: { mark: NowMark; note?: string; actions?: readonly NowAction[] },
): NowRow {
  const owner = ctx.owners.get(plan.slug)
  return {
    id: plan.slug,
    mark: shape.mark,
    label: oneLine(plan.title, NOW_TITLE_CHARACTERS),
    ref: plan.slug,
    ...(shape.note !== undefined && { note: shape.note }),
    plan: plan.slug,
    ...(owner !== undefined && { item: owner.key }),
    actions: shape.actions ?? [],
  }
}

/** The plans a person stopped, each with how far it came and whether it can resume. */
function parkedRows(ctx: NowContext, shown: ReadonlySet<string>): NowRow[] {
  return ctx.published
    .filter((plan) => !shown.has(plan.slug) && stoppedByPerson(plan))
    .map((plan) => {
      const scope = planScope(plan, ctx.owners.get(plan.slug))
      const progress = progressOf(scope)
      let note = `${progress.counter} done`
      const actions: NowAction[] = []
      if (blockedByExhaustedRetries(scope)) {
        note = needsNextStep(scope)
      } else if (runRefusal(plan) === undefined) {
        actions.push({ kind: "resume", label: "resume", primary: false, plan: plan.slug })
      }
      return planRow(ctx, plan, {
        mark: "stopped",
        note,
        actions,
      })
    })
}

/** The delivered plans whose request waits for a review no block shows, as the design's one line and its detail. */
function waitingRows(ctx: NowContext, shown: ReadonlySet<string>): NowRow[] {
  return ctx.published
    .filter((plan) => !shown.has(plan.slug) && plan.execution === "in review")
    .map((plan) => {
      const since = plan.checkpoint?.updatedAt
      let age: string | undefined
      if (since !== undefined) {
        age = ageText(ctx.now, since)
      }
      const owner = ctx.owners.get(plan.slug)
      return {
        ...planRow(ctx, plan, {
          mark: "waiting",
          note: dotted([requestName(plan), age]),
        }),
        label: plan.slug,
        detail: requestDetail(ctx, plan, owner),
        ...(owner !== undefined && { item: owner.key }),
        ...requestUrl(plan),
        actions: requestActions(ctx, plan),
      }
    })
}

/** What the row of a batch with no review says. */
const NOT_REVIEWED_NOTE = "not reviewed: it cannot be approved yet"

/**
 * The planning batches not reviewed that no block shows: one row for each batch, which opens its
 * first plan, with the review that lets it be approved.
 */
function planningRows(ctx: NowContext, shown: ReadonlySet<string>): NowRow[] {
  const unreviewed = ctx.inputs.plans.filter(
    (plan) =>
      plan.planningAuthoring === true &&
      !shown.has(plan.slug) &&
      !shown.has(plan.planningBranch ?? plan.slug),
  )
  const batches = Map.groupBy(unreviewed, (plan) => plan.planningBranch ?? plan.slug)
  return [...batches].map(([branch, plans]): NowRow => {
    const [first] = plans as [DashboardPlan, ...DashboardPlan[]]
    let label = oneLine(first.title, NOW_TITLE_CHARACTERS)
    if (plans.length > 1) {
      label = `${label} and ${plans.length - 1} more`
    }
    return {
      id: `planning:${branch}`,
      mark: "waiting",
      label,
      note: NOT_REVIEWED_NOTE,
      plan: first.slug,
      actions: [
        { kind: "repair", label: "review it", primary: false, target: proposalRepairTarget(first) },
      ],
    }
  })
}

/** The plans not started that wait on other plans, each with what it waits for. */
function blockedRows(ctx: NowContext, shown: ReadonlySet<string>): NowRow[] {
  return ctx.published
    .filter(
      (plan) =>
        !shown.has(plan.slug) &&
        plan.execution === "not started" &&
        plan.dependencyBlockers !== undefined &&
        plan.dependencyBlockers.length > 0,
    )
    .map((plan) =>
      planRow(ctx, plan, {
        mark: "waiting",
        note: oneLine(
          `waits on ${(plan.dependencyBlockers ?? []).join("; ")}`,
          NOW_NOTE_CHARACTERS,
        ),
      }),
    )
}

function startRow(ctx: NowContext, plan: DashboardPlan): NowRow {
  return planRow(ctx, plan, {
    mark: "pending",
    actions: [{ kind: "start", label: "start", primary: false, plan: plan.slug }],
  })
}

/** With a scoped watch, only its own item's published plans are candidates. */
function watchPlans(ctx: NowContext): ReadonlySet<string> | undefined {
  const { watch, intake } = ctx.inputs
  if ((watch.kind === "on" || watch.kind === "resumes") && watch.item !== undefined) {
    return new Set(intake.find(({ key }) => key === watch.item)?.plans)
  }
  return undefined
}

/** The mode's candidates come before untaken tracker items. Fresh plans outside its selection can be started by name. */
function nextSections(ctx: NowContext, shown: ReadonlySet<string>): NowSection[] {
  const { attempted, auto, settings, watch } = ctx.inputs
  const offered = offeredPlans(ctx.published)
  const scheduled = scheduledPlans(offered, settings.planFilter, watchPlans(ctx), attempted)
  const selected = new Set(scheduled.map(({ plan }) => plan.slug))
  const activeMode = auto || watch.kind === "on" || watch.kind === "resumes"
  const next = scheduled.flatMap(({ plan, resumed }) => {
    if (resumed && activeMode) {
      return [planRow(ctx, plan, { mark: "pending", note: "eligible to resume" })]
    }
    if (plan.execution === "not started" && !shown.has(plan.slug)) {
      return [startRow(ctx, plan)]
    }
    return []
  })
  const manual = offered
    .filter(
      (plan) =>
        plan.execution === "not started" && !shown.has(plan.slug) && !selected.has(plan.slug),
    )
    .map((plan) => startRow(ctx, plan))
  let more = ctx.inputs.work?.available?.more
  if (ctx.inputs.intakeIncomplete) {
    more = undefined
  }
  return [
    ...rowsSection("next", [...next, ...untakenRows(ctx)], MAX_NEXT_ITEMS, more),
    ...rowsSection("manual-start", manual),
  ]
}

/** The blocks that need a person and did not fit as blocks, as rows with their first card's buttons. */
function alsoWaitingRows(drafts: readonly NowDraft[]): NowRow[] {
  return drafts.map((draft) => {
    const [first] = draft.block.sections
    let actions: readonly NowAction[] = []
    let firstTask: string | undefined
    if (first?.kind === "cards") {
      const [firstCard] = first.cards
      actions = firstCard?.actions ?? []
      firstTask = firstCard?.task
    }
    const { subject } = draft.block
    return {
      id: draft.block.id,
      mark: "failed",
      label: subject.title,
      ...(subject.aside !== undefined && { ref: subject.aside }),
      note: draft.block.headline,
      detail: draft.block.sentence,
      ...(subject.plan !== undefined && { plan: subject.plan.slug }),
      ...(firstTask !== undefined && { task: firstTask }),
      ...(subject.item !== undefined && { item: subject.item.key }),
      actions,
    }
  })
}

/** Every quiet list. An eligible resume also has its own run details and actions elsewhere. */
function quietSections(
  ctx: NowContext,
  shown: ReadonlySet<string>,
  overflow: readonly NowDraft[],
): NowSection[] {
  return [
    ...rowsSection("also-waiting", alsoWaitingRows(overflow)),
    ...rowsSection("parked", parkedRows(ctx, shown)),
    ...rowsSection("planning", planningRows(ctx, shown)),
    ...rowsSection("for-watch", forWatchRows(ctx)),
    ...nextSections(ctx, shown),
    ...rowsSection("waiting", waitingRows(ctx, shown)),
    ...rowsSection("blocked", blockedRows(ctx, shown)),
  ]
}

export { quietSections }

/**
 * The quiet lists of the Now view, under its blocks: what also waits for the person, what a person
 * stopped, what waits on others, what is blocked and what is next. Each row names its plan, and its
 * item when it has one, so a press runs on the right work.
 */
import { offeredForImplementation, runRefusal } from "./dashboardRun.ts"
import type { DashboardPlan } from "./dashboardTypes.ts"
import { MAX_NEXT_ITEMS, NOW_NOTE_CHARACTERS, NOW_TITLE_CHARACTERS } from "./nowViewBounds.ts"
import { requestName } from "./nowViewCards.ts"
import type { NowContext, NowDraft } from "./nowViewContext.ts"
import { progressOf } from "./nowViewRail.ts"
import { stoppedByPerson } from "./nowViewRun.ts"
import { rowsSection } from "./nowViewSections.ts"
import { planScope } from "./nowViewTasks.ts"
import { ageText, dotted, itemLabel, oneLine } from "./nowViewText.ts"
import type { NowAction, NowMark, NowRow, NowSection } from "./nowViewTypes.ts"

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

/** The plans a person stopped, each with how far it came and the button that resumes it. */
function parkedRows(ctx: NowContext, shown: ReadonlySet<string>): NowRow[] {
  return ctx.published
    .filter((plan) => !shown.has(plan.slug) && stoppedByPerson(plan))
    .map((plan) => {
      const progress = progressOf(planScope(plan, ctx.owners.get(plan.slug)))
      const actions: NowAction[] = []
      if (runRefusal(plan) === undefined) {
        actions.push({ kind: "resume", label: "resume", primary: false, plan: plan.slug })
      }
      return planRow(ctx, plan, {
        mark: "stopped",
        note: `${progress.counter} done`,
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
        detail: "awaits its merge",
        ...(owner !== undefined && { item: owner.key }),
      }
    })
}

/** The plans still being written that no planning card covers: one row for each branch. */
function planningRows(ctx: NowContext): NowRow[] {
  if (ctx.inputs.workCards.some((card) => card.kind === "planning" && !card.stale)) {
    return []
  }
  const branches = new Map<string, DashboardPlan[]>()
  for (const plan of ctx.inputs.plans.filter((entry) => entry.planningAuthoring === true)) {
    const branch = plan.planningBranch ?? plan.slug
    branches.set(branch, [...(branches.get(branch) ?? []), plan])
  }
  return [...branches].map(([branch, plans]) => {
    let label = branch
    const [only] = plans
    if (plans.length === 1 && only !== undefined) {
      label = only.title
    }
    return {
      id: `planning:${branch}`,
      mark: "running",
      label: oneLine(label, NOW_TITLE_CHARACTERS),
      note: "being written; nothing to approve yet",
      actions: [],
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

/** The tracker's open items nobody took yet, each with what happens to it: the watch takes it, or a person starts the watch. */
function untakenRows(ctx: NowContext): NowRow[] {
  const { watch, work } = ctx.inputs
  const items = (work?.items ?? []).filter((item) => item.state === "available")
  return items.map((item) => {
    let note = "start the watch to take it"
    if (watch.kind === "on" && (watch.item === undefined || watch.item === item.key)) {
      note = "taken at the next look"
    }
    return {
      id: `work:${item.key}`,
      mark: "pending",
      label: oneLine(`${itemLabel(item.key)} ${item.title}`, NOW_TITLE_CHARACTERS),
      note,
      item: item.key,
      actions: [],
    }
  })
}

/** What a person may start next: first the tracker's items nobody took, then approved plans not started; three in all, the rest counted. */
function nextSection(ctx: NowContext, shown: ReadonlySet<string>): NowSection[] {
  const plans = ctx.published
    .filter(
      (plan) =>
        !shown.has(plan.slug) && plan.execution === "not started" && offeredForImplementation(plan),
    )
    .map((plan) =>
      planRow(ctx, plan, {
        mark: "pending",
        actions: [{ kind: "start", label: "start", primary: false, plan: plan.slug }],
      }),
    )
  const offered = [...untakenRows(ctx), ...plans]
  const [section] = rowsSection("next", offered.slice(0, MAX_NEXT_ITEMS))
  if (section === undefined) {
    return []
  }
  return [{ ...section, count: offered.length, more: Math.max(0, offered.length - MAX_NEXT_ITEMS) }]
}

/** The blocks that need a person and did not fit as blocks, as rows with their first card's buttons. */
function alsoWaitingRows(drafts: readonly NowDraft[]): NowRow[] {
  return drafts.map((draft) => {
    const [first] = draft.block.sections
    let actions: readonly NowAction[] = []
    if (first?.kind === "cards") {
      actions = first.cards[0]?.actions ?? []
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
      ...(subject.item !== undefined && { item: subject.item.key }),
      actions,
    }
  })
}

/** Every quiet list, none of them holding a plan a block already shows. */
function quietSections(
  ctx: NowContext,
  shown: ReadonlySet<string>,
  overflow: readonly NowDraft[],
): NowSection[] {
  return [
    ...rowsSection("also-waiting", alsoWaitingRows(overflow)),
    ...rowsSection("parked", parkedRows(ctx, shown)),
    ...rowsSection("planning", planningRows(ctx)),
    ...nextSection(ctx, shown),
    ...rowsSection("waiting", waitingRows(ctx, shown)),
    ...rowsSection("blocked", blockedRows(ctx, shown)),
  ]
}

export { quietSections }

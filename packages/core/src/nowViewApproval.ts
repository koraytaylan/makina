/**
 * The blocks of the plans that await approval in the Now view: a batch a person approves, one the
 * watch queues for automatic approval, and one whose approval is being proven.
 */

import { LEGACY_APPROVAL_PREFIX } from "./approvalWording.ts"
import { countOf } from "./countText.ts"
import type { DashboardPlan } from "./dashboardTypes.ts"
import type { NowContext, NowDraft, NowGroup } from "./nowViewContext.ts"
import type { NowIntake } from "./nowViewInputs.ts"
import { type ApprovalWay, approvalCard } from "./nowViewNeedCards.ts"
import { itemSubject, planSubject, type RailKind, railOf } from "./nowViewRail.ts"
import { cardsSection, leftEntries, leftRows, rowsSection } from "./nowViewSections.ts"
import { planRows, planScope } from "./nowViewTasks.ts"
import { ageText } from "./nowViewText.ts"
import type { NowBlockState, NowCard, NowSectionId, NowSubject, NowTone } from "./nowViewTypes.ts"
import type { StoredWorkCard } from "./workCards.ts"

/** The plans that await approval, grouped by the branch that approves them all at once. */
function stagedBatches(ctx: NowContext): Map<string, DashboardPlan[]> {
  const batches = new Map<string, DashboardPlan[]>()
  const staged = ctx.inputs.plans.filter(
    (plan) => plan.staged && !plan.invalidRecord && !plan.planningAuthoring,
  )
  for (const plan of staged) {
    const target = plan.planningBranch ?? `${LEGACY_APPROVAL_PREFIX}${plan.slug}`
    batches.set(target, [...(batches.get(target) ?? []), plan])
  }
  return batches
}

/** The rows of the plans of a batch, each task with what it waits for. */
function batchRows(plans: readonly DashboardPlan[], owner: NowIntake | undefined) {
  return plans.flatMap((plan) => planRows(planScope(plan, owner)))
}

/** The rail an approval is on: an item's, or a proposal's of a plan no item owns. */
function approvalKind(owner: NowIntake | undefined): RailKind {
  if (owner === undefined) {
    return "proposal"
  }
  return "item"
}

/** What an approval block says: how the item was read, or how many plans are written. */
function approvalSentence(plans: number, tasks: number, owner: NowIntake | undefined): string {
  if (owner !== undefined) {
    return `the item is read into ${countOf(tasks, "task")}`
  }
  if (plans > 1) {
    return `${plans} plans are written`
  }
  return `the plan has ${countOf(tasks, "task")}`
}

/** Who approves the batch: an approval under way wins over the settings, which win over a person. */
function approvalWay(ctx: NowContext, target: string, owner: NowIntake | undefined): ApprovalWay {
  if (ctx.approving.has(target)) {
    return "proving"
  }
  if (owner === undefined || ctx.inputs.settings.approves !== "automatic") {
    return "you"
  }
  if (ctx.intakeQueueBlocked) {
    return "intake-unreadable"
  }
  if (ctx.watchCovers(owner.key)) {
    return "automatic"
  }
  return "unwatched"
}

/** The words of a batch that waits for a person's approval. */
const NEEDS_YOU = {
  headline: "Waiting for you",
  tone: "wait",
  state: "needs you",
  group: "needs",
  section: "needs-you",
} as const

/** The words, rail tone and group of an approval block by who approves. */
const APPROVAL_BLOCKS: Readonly<
  Record<
    ApprovalWay,
    {
      headline: string
      sentence?: string
      waits?: string
      tone: NowTone
      state: NowBlockState
      group: NowGroup
      section: NowSectionId
    }
  >
> = {
  you: NEEDS_YOU,
  unwatched: NEEDS_YOU,
  "intake-unreadable": {
    ...NEEDS_YOU,
    headline: "Awaiting readable intake records",
    sentence: "The watch's intake queue cannot be read in full.",
  },
  automatic: {
    headline: "Awaiting automatic approval",
    sentence: "The watch will check the plan before approving it.",
    waits: "the watch approves the plan once it has checked it",
    tone: "wait",
    state: "working",
    group: "working",
    section: "working",
  },
  proving: {
    headline: "Approving",
    sentence: "Proving the plan before it lands.",
    tone: "work",
    state: "working",
    group: "working",
    section: "working",
  },
}

/** The block of a batch of plans that awaits a person's approval, or whose approval is under way. */
function approvalDraft(
  ctx: NowContext,
  target: string,
  plans: readonly DashboardPlan[],
  owner: NowIntake | undefined,
): NowDraft {
  const [first] = plans
  const rows = batchRows(plans, owner)
  let reading: StoredWorkCard | undefined
  if (owner !== undefined) {
    reading = ctx.readings.get(owner.key)
  }
  const left = leftEntries(owner, reading)
  let waited: string | undefined
  if (owner?.savedAt !== undefined) {
    waited = ageText(ctx.now, owner.savedAt)
  }
  const way = approvalWay(ctx, target, owner)
  const words = APPROVAL_BLOCKS[way]
  const card: NowCard = approvalCard({
    plans,
    target,
    way,
    ...(owner !== undefined && { item: owner.key }),
    tasks: rows.length,
    left: left.length,
    ...(waited !== undefined && { waited }),
  })
  let subject: NowSubject = { title: `${plans.length} plans` }
  if (owner !== undefined) {
    subject = itemSubject(owner)
  } else if (plans.length === 1 && first !== undefined) {
    subject = planSubject(first, undefined)
  }
  const planningSavedAt = plans.reduce<number | undefined>((latest, plan) => {
    if (plan.planningSavedAt === undefined) {
      return latest
    }
    if (latest === undefined || plan.planningSavedAt > latest) {
      return plan.planningSavedAt
    }
    return latest
  }, undefined)
  return {
    block: {
      id: `approve:${target}`,
      state: words.state,
      subject,
      rail: railOf(ctx, approvalKind(owner), "approve", words.tone),
      headline: words.headline,
      sentence: words.sentence ?? approvalSentence(plans.length, rows.length, owner),
      ...(words.waits !== undefined && { waits: words.waits }),
      ...(waited !== undefined && { clock: waited }),
      sections: [
        ...cardsSection(words.section, [card]),
        ...rowsSection("plan", rows),
        ...rowsSection("left-out", leftRows(left, owner?.key ?? target)),
      ],
      actions: [],
    },
    group: words.group,
    at: owner?.savedAt ?? planningSavedAt ?? 0,
    slugs: [target, ...plans.map((plan) => plan.slug)],
  }
}

/** Every approval block: one for each batch of plans the dashboard holds that awaits approval. */
function approvalDrafts(ctx: NowContext): NowDraft[] {
  return [...stagedBatches(ctx)].map(([target, plans]) =>
    approvalDraft(ctx, target, plans, ctx.branches.get(target)),
  )
}

export { approvalDrafts }

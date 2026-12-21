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
import type {
  NowAction,
  NowBlockState,
  NowCard,
  NowSectionId,
  NowSubject,
  NowTone,
} from "./nowViewTypes.ts"
import type { StoredWorkCard } from "./workCards.ts"

/** The plans that await approval, grouped by the branch that approves them all at once. */
function stagedBatches(ctx: NowContext): Map<string, DashboardPlan[]> {
  const batches = new Map<string, DashboardPlan[]>()
  // A batch changed since its review still waits for the person, to be reviewed again.
  const staged = ctx.inputs.plans.filter(
    (plan) =>
      plan.staged && !plan.invalidRecord && (!plan.planningAuthoring || plan.planningChanged),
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

/**
 * Who approves the batch: an approval under way wins, then a batch that cannot be approved as it
 * stands, then the watch's refused approval, then the settings, which win over a person.
 */
function approvalWay(
  ctx: NowContext,
  target: string,
  plans: readonly DashboardPlan[],
  owner: NowIntake | undefined,
): ApprovalWay {
  if (ctx.approving.has(target)) {
    return "proving"
  }
  if (plans.some((plan) => plan.planningChanged)) {
    return "changed"
  }
  if (owner?.approvalRetry !== undefined) {
    return "refused"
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
  changed: {
    ...NEEDS_YOU,
    headline: "Changed since its review",
    sentence: "Its branch moved after the review. Review it again to approve it.",
  },
  refused: {
    ...NEEDS_YOU,
    headline: "Automatic approval refused",
    sentence: "The watch could not approve the plan. Fix the cause, or approve it here.",
  },
  proving: {
    headline: "Approving",
    tone: "work",
    state: "working",
    group: "working",
    section: "working",
  },
}

/** What a batch is about: its item, its one plan, or how many plans it holds. */
function batchSubject(plans: readonly DashboardPlan[], owner: NowIntake | undefined): NowSubject {
  const [first] = plans
  if (owner !== undefined) {
    return itemSubject(owner)
  }
  if (plans.length === 1 && first !== undefined) {
    return planSubject(first, undefined)
  }
  return { title: `${plans.length} plans` }
}

/** When the newest of a batch's records was saved, when one says. */
function latestSave(plans: readonly DashboardPlan[]): number | undefined {
  const saved = plans.flatMap((plan) => plan.planningSavedAt ?? [])
  if (saved.length === 0) {
    return undefined
  }
  return Math.max(...saved)
}

/** What an approval under way does: a planning batch lands as reviewed, a legacy draft is proven first. */
function provingSentence(way: ApprovalWay, target: string): string | undefined {
  if (way !== "proving") {
    return undefined
  }
  if (target.startsWith(LEGACY_APPROVAL_PREFIX)) {
    return "Proving the plan before it lands."
  }
  return "Checking the batch and landing it on the base branch."
}

/** The stop button of an approval under way. */
function stopActions(way: ApprovalWay, target: string): NowAction[] {
  if (way !== "proving") {
    return []
  }
  return [{ kind: "stop", label: "stop", primary: false, target }]
}

/** The block of a batch of plans that awaits a person's approval, or whose approval is under way. */
function approvalDraft(
  ctx: NowContext,
  target: string,
  plans: readonly DashboardPlan[],
  owner: NowIntake | undefined,
): NowDraft {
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
  const way = approvalWay(ctx, target, plans, owner)
  const words = APPROVAL_BLOCKS[way]
  const card: NowCard = approvalCard({
    plans,
    target,
    way,
    ...(way === "refused" && { cause: owner?.approvalRetry?.cause }),
    ...(owner !== undefined && { item: owner.key }),
    tasks: rows.length,
    left: left.length,
    ...(waited !== undefined && { waited }),
  })
  return {
    block: {
      id: `approve:${target}`,
      state: words.state,
      subject: batchSubject(plans, owner),
      rail: railOf(ctx, approvalKind(owner), "approve", words.tone),
      headline: words.headline,
      sentence:
        words.sentence ??
        provingSentence(way, target) ??
        approvalSentence(plans.length, rows.length, owner),
      ...(words.waits !== undefined && { waits: words.waits }),
      ...(waited !== undefined && { clock: waited }),
      sections: [
        ...cardsSection(words.section, [card]),
        ...rowsSection("plan", rows),
        ...rowsSection("left-out", leftRows(left, owner?.key ?? target)),
      ],
      actions: stopActions(way, target),
    },
    group: words.group,
    at: owner?.savedAt ?? latestSave(plans) ?? 0,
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

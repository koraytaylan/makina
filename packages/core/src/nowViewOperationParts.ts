/**
 * The pieces of an operation's block in the Now view: its card, actions, subject,
 * rail and rows, built from the card the operation keeps.
 */
import type { DashboardPlan } from "./dashboardTypes.ts"
import { stageAgents } from "./nowViewAgents.ts"
import { MAX_NOW_LOG_LINES, NOW_CAUSE_CHARACTERS, NOW_TITLE_CHARACTERS } from "./nowViewBounds.ts"
import { repairTrack, stageWord } from "./nowViewCards.ts"
import type { NowContext, NowDraft } from "./nowViewContext.ts"
import { END_WORDS, type Shown, STOP_QUESTIONS, words } from "./nowViewOperationWords.ts"
import { itemSubject, itemSubjectKey, planSubject, railKindOf, railOf } from "./nowViewRail.ts"
import { hasRequest, runStep } from "./nowViewRunParts.ts"
import { rowsSection } from "./nowViewSections.ts"
import { ageText, clockText, itemLabel, oneLine } from "./nowViewText.ts"
import type {
  NowAction,
  NowCard,
  NowRail,
  NowRow,
  NowSection,
  NowStep,
  NowSubject,
  NowTone,
} from "./nowViewTypes.ts"
import { watchRail, watchStops } from "./nowViewWatchBlocks.ts"
import type { OperationCard } from "./operationRecords.ts"
import {
  INTAKE_OPERATION,
  ITEM_RUN_OPERATION,
  operationEnded,
  WATCH_OPERATION,
} from "./operationShape.ts"
import { REPAIR_CARD } from "./taskStages.ts"

/** The operations whose rail is the watch's, and the step of an item's rail each stage sits at. */
const WATCH_OPERATIONS: ReadonlySet<string> = new Set([
  INTAKE_OPERATION,
  WATCH_OPERATION,
  ITEM_RUN_OPERATION,
])
const ITEM_STEPS: Readonly<Record<string, NowStep>> = {
  read: "read",
  approve: "approve",
  closed: "closed",
}

/** The published plans an operation names, in its order. */
function plansOf(ctx: NowContext, card: OperationCard): DashboardPlan[] {
  return (card.operation.plans ?? []).flatMap(
    (slug) => ctx.published.find((plan) => plan.slug === slug) ?? [],
  )
}

/** What an operation's card and subject name at the right: its first plan, else its batch or item. */
function asideOf(card: OperationCard): string | undefined {
  const named = card.operation.plans?.[0] ?? card.operation.branch
  if (named === undefined && card.item !== undefined) {
    return itemLabel(card.item)
  }
  return named
}

/** The actions of an operation that ended: the command that starts it again, when it says one. */
function retryActions({ card, state }: Shown): NowAction[] {
  const { retry } = card.operation
  if (retry === undefined || !operationEnded(state)) {
    return []
  }
  const { kind, label, target } = retry
  if (kind === "watch") {
    return [{ kind, label, primary: true }]
  }
  if (kind === "start" || kind === "resume" || kind === "check") {
    return [{ kind, label, primary: true, plan: target }]
  }
  // A batch of one plan may be started in the same step as it is approved.
  const single = kind === "approve" && card.operation.plans?.length === 1
  return [{ kind, label, primary: true, target, ...(single && { start: true as const }) }]
}

/** The button that removes the notice of an operation that ended. */
function dismissActions({ card, state }: Shown): NowAction[] {
  if (!operationEnded(state)) {
    return []
  }
  return [{ kind: "dismiss", label: "dismiss", primary: false, target: card.operation.ref }]
}

/** The stop button of a live operation that can be stopped. */
function stopActions(ctx: NowContext, { card, state }: Shown): NowAction[] {
  const { control, ref, name } = card.operation
  // An intake step is the watch's: its stop is the watch's.
  if (name === INTAKE_OPERATION && !operationEnded(state)) {
    return watchStops(ctx)
  }
  if (control === undefined || operationEnded(state) || state === "stopping") {
    return []
  }
  const [plan] = plansOf(ctx, card)
  const question = STOP_QUESTIONS[card.operation.name]?.(card.title)
  return [
    {
      kind: "stop",
      label: "stop",
      primary: false,
      target: ref,
      ...(plan !== undefined && { plan: plan.slug }),
      ...(question !== undefined && { question }),
    },
  ]
}

/** The cause a card shows: the blocker a live repair works on, or why ended work ended. */
function cardCause({ card, state }: Shown, held: string | undefined): string | undefined {
  const { cause, augments } = card.operation
  if (cause === undefined) {
    return held
  }
  if (augments && !operationEnded(state)) {
    return `Blocker: ${oneLine(cause, NOW_CAUSE_CHARACTERS)}`
  }
  return oneLine(cause, NOW_CAUSE_CHARACTERS)
}

/**
 * The card of an operation. `held` is the repair card its plan's stage record already draws, whose
 * agents and log are kept when it has them.
 */
function operationCard(ctx: NowContext, shown: Shown, held?: NowCard): NowCard {
  const { card, state } = shown
  const { name, ref, repair, agents: heldAgents, log = [] } = card.operation
  const [plan] = plansOf(ctx, card)
  const own = stageAgents(
    { stage: card.stage, at: card.updatedAt, agents: heldAgents },
    ctx.now,
    repair && "repair",
  )
  let agents = { agents: held?.agents ?? [], more: held?.moreAgents ?? 0 }
  if (agents.agents.length === 0) {
    agents = own
  }
  let lines = held?.log ?? []
  if (lines.length === 0) {
    lines = log.slice(-MAX_NOW_LOG_LINES).map((line) => oneLine(line, NOW_CAUSE_CHARACTERS))
  }
  const ended = operationEnded(state)
  let clock = clockText(ctx.now, card.startedAt)
  let stage = stageWord(card.stage)
  if (ended) {
    clock = ageText(ctx.now, card.updatedAt)
    stage = END_WORDS[state].headline
  }
  const cause = cardCause(shown, held?.cause)
  const subtitle = asideOf(card)
  return {
    ...held,
    id: held?.id ?? `operation:${ref}`,
    tone: words(shown).tone,
    title: name,
    ...(subtitle !== undefined && { subtitle }),
    ...(plan !== undefined && { plan: plan.slug }),
    ...(plan !== undefined && repair && { task: REPAIR_CARD }),
    clock,
    stage,
    ...(card.model !== undefined && { who: card.model }),
    ...(repair && !ended && { track: repairTrack(card.stage) }),
    agents: agents.agents,
    moreAgents: agents.more,
    ...(cause !== undefined && { cause }),
    log: lines,
    actions: retryActions(shown),
  }
}

function subjectOf(ctx: NowContext, card: OperationCard): NowSubject {
  const [plan] = plansOf(ctx, card)
  if (plan !== undefined) {
    return planSubject(plan, ctx.owners.get(plan.slug))
  }
  const record = ctx.inputs.intake.find((entry) => entry.key === card.item)
  if (record !== undefined) {
    return itemSubject(record)
  }
  const aside = asideOf(card)
  return {
    title: oneLine(card.title, NOW_TITLE_CHARACTERS),
    ...(aside !== undefined && { aside }),
  }
}

/** The rail of an operation no block gave one: its plan's, a planning's, or the repair's own step. */
function ownRail(ctx: NowContext, card: OperationCard, tone: NowTone): NowRail {
  const [plan] = plansOf(ctx, card)
  if (plan !== undefined) {
    const owner = ctx.owners.get(plan.slug)
    return railOf(ctx, railKindOf(owner, hasRequest(plan)), runStep(plan), tone)
  }
  if (WATCH_OPERATIONS.has(card.operation.name)) {
    return watchRail(ctx, ITEM_STEPS[card.stage] ?? "read", tone)
  }
  if (card.operation.repair && card.operation.branch === undefined) {
    return { steps: ["repair"], current: 0, tone }
  }
  return railOf(ctx, "proposal", "plan", tone)
}

/** The other plans the drafts an operation takes over showed. */
function includedRows(ctx: NowContext, replaced: readonly NowDraft[], base: string): NowRow[] {
  return replaced.flatMap((draft): NowRow[] => {
    const slug = draft.block.subject.plan?.slug
    if (slug === undefined || slug === base || !ctx.published.some((plan) => plan.slug === slug)) {
      return []
    }
    return [
      {
        id: slug,
        mark: "running",
        label: draft.block.subject.title,
        ref: slug,
        plan: slug,
        actions: [],
      },
    ]
  })
}

function questionRows({ card, state }: Shown): NowSection[] {
  if (state !== "answers") {
    return []
  }
  return rowsSection(
    "questions",
    (card.operation.questions ?? []).map(
      (question, index): NowRow => ({
        id: `${card.operation.ref}/question:${index}`,
        mark: "waiting",
        label: oneLine(question, NOW_CAUSE_CHARACTERS),
        actions: [],
      }),
    ),
  )
}

/** The plans, planning batch and tracker item an operation works on. */
function subjectsOf(card: OperationCard): string[] {
  const { plans = [], branch } = card.operation
  const subjects = [...plans]
  if (branch !== undefined) {
    subjects.push(branch)
  }
  if (card.item !== undefined) {
    subjects.push(itemSubjectKey(card.item))
  }
  return subjects
}

export {
  dismissActions,
  includedRows,
  operationCard,
  ownRail,
  plansOf,
  questionRows,
  stopActions,
  subjectOf,
  subjectsOf,
}

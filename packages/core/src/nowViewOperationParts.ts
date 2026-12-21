/**
 * The pieces of an operation's block in the Now view: its words, sentence, card, actions, subject,
 * rail and rows, built from the card the operation keeps.
 */
import { REPAIR_COMMAND_NAME } from "./commandText.ts"
import type { DashboardPlan } from "./dashboardTypes.ts"
import { stageAgents } from "./nowViewAgents.ts"
import {
  MAX_NOW_LOG_LINES,
  NOW_CAUSE_CHARACTERS,
  NOW_NOTE_CHARACTERS,
  NOW_TITLE_CHARACTERS,
} from "./nowViewBounds.ts"
import { repairTrack, stageWord } from "./nowViewCards.ts"
import type { NowContext, NowDraft, NowGroup } from "./nowViewContext.ts"
import { planSubject, railKindOf, railOf } from "./nowViewRail.ts"
import { hasRequest, runStep } from "./nowViewRunParts.ts"
import { rowsSection } from "./nowViewSections.ts"
import { ageText, clockText, oneLine } from "./nowViewText.ts"
import type {
  NowAction,
  NowBlockState,
  NowCard,
  NowRail,
  NowRow,
  NowSection,
  NowSubject,
  NowTone,
} from "./nowViewTypes.ts"
import type { OperationCard } from "./operationRecords.ts"
import { type OperationState, operationEnded } from "./operationShape.ts"
import { REPAIR_CARD } from "./taskStages.ts"

/** What a block says while the operation it shows is being stopped. */
const STOPPING_SENTENCE = "Interrupting the work."
/** What a block waiting for its chat says it waits for. */
const CHAT_WAITS = "this chat's next step continues it"
/** What an ended operation with no cause says. */
const NO_CAUSE = "It ended without a result."

/** An operation the view shows, with the state it shows it in. */
interface Shown {
  readonly card: OperationCard
  readonly state: OperationState
}

/** The words, tone and group of a block, by the state of its operation. */
interface Words {
  readonly headline: string
  readonly tone: NowTone
  readonly state: NowBlockState
  readonly group: NowGroup
  readonly waits?: string
}

/** The words of an operation that ended without what it was asked. */
const END_WORDS: Readonly<Record<string, { headline: string; tone: NowTone }>> = {
  failed: { headline: "failed", tone: "failed" },
  rejected: { headline: "rejected", tone: "failed" },
  answers: { headline: "needs your answers", tone: "wait" },
  interrupted: { headline: "interrupted", tone: "failed" },
  action: { headline: "needs you", tone: "failed" },
}

function words({ card, state }: Shown): Words {
  const { name, running, repair } = card.operation
  if (operationEnded(state)) {
    const ended = END_WORDS[state]
    return {
      headline: `${name} ${ended.headline}`,
      tone: ended.tone,
      state: "needs you",
      group: "needs",
    }
  }
  let live: Pick<Words, "state" | "group" | "tone"> = {
    state: "working",
    group: "working",
    tone: "work",
  }
  if (repair) {
    live = { state: "repairing", group: "repairing", tone: "repair" }
  }
  if (state === "chat") {
    return {
      ...live,
      headline: `${running} \u00b7 waiting for this chat`,
      tone: "wait",
      waits: CHAT_WAITS,
    }
  }
  if (state === "person") {
    return { headline: "Waiting for you", tone: "wait", state: "needs you", group: "needs" }
  }
  if (state === "stopping") {
    return { ...live, headline: "Stopping", tone: "wait" }
  }
  return { ...live, headline: running }
}

/** The one sentence under an operation's rail: what it does now, or why it ended. */
function sentence({ card, state }: Shown): string {
  const { cause, name, repair } = card.operation
  if (state === "answers" && repair) {
    return `Type /${REPAIR_COMMAND_NAME} again with your answers.`
  }
  if (operationEnded(state)) {
    return oneLine(cause ?? NO_CAUSE, NOW_NOTE_CHARACTERS)
  }
  if (state === "stopping") {
    return STOPPING_SENTENCE
  }
  return oneLine(card.note ?? `${name} is under way.`, NOW_NOTE_CHARACTERS)
}

/** The published plans an operation names, in its order. */
function plansOf(ctx: NowContext, card: OperationCard): DashboardPlan[] {
  return (card.operation.plans ?? []).flatMap(
    (slug) => ctx.published.find((plan) => plan.slug === slug) ?? [],
  )
}

/** What an operation's card and subject name at the right: its first plan, else its batch. */
function asideOf(card: OperationCard): string | undefined {
  return card.operation.plans?.[0] ?? card.operation.branch
}

/** The actions of an operation that ended: the command that starts it again, when it says one. */
function retryActions({ card, state }: Shown): NowAction[] {
  const { retry } = card.operation
  if (retry === undefined || !operationEnded(state)) {
    return []
  }
  const { kind, label, target } = retry
  if (kind === "start" || kind === "resume") {
    return [{ kind, label, primary: true, plan: target }]
  }
  return [{ kind, label, primary: true, target }]
}

/** The stop button of a live operation that can be stopped. */
function stopActions(ctx: NowContext, { card, state }: Shown): NowAction[] {
  const { control, ref } = card.operation
  if (control === undefined || operationEnded(state) || state === "stopping") {
    return []
  }
  const [plan] = plansOf(ctx, card)
  return [
    {
      kind: "stop",
      label: "stop",
      primary: false,
      target: ref,
      ...(plan !== undefined && { plan: plan.slug }),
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
  const aside = card.operation.branch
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

function subjectsOf(card: OperationCard): string[] {
  const { plans = [], branch } = card.operation
  if (branch === undefined) {
    return [...plans]
  }
  return [...plans, branch]
}

export type { Shown }
export {
  includedRows,
  operationCard,
  ownRail,
  plansOf,
  questionRows,
  sentence,
  stopActions,
  subjectOf,
  subjectsOf,
  words,
}

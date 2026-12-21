/**
 * The cards of the work that needs a person in the Now view: a plan or proposal that awaits approval,
 * and a run that failed, was interrupted or stopped for a cause that is not a person's stop request.
 * Each carries the actions its commands already implement.
 */
import { STOP_COMMAND_NAME } from "./commandText.ts"
import { countOf } from "./countText.ts"
import { canRequestStop, proposalRepairTarget, runReason, runRefusal } from "./dashboardRun.ts"
import type { DashboardPlan } from "./dashboardTypes.ts"
import { NOW_CAUSE_CHARACTERS } from "./nowViewBounds.ts"
import type { NowContext } from "./nowViewContext.ts"
import { blockedByExhaustedRetries, failedRetryNote, repairGaveUp } from "./nowViewNext.ts"
import { retryAction, type TaskScope, taskName } from "./nowViewTasks.ts"
import { ageText, dotted, oneLine } from "./nowViewText.ts"
import type { NowAction, NowCard, NowStep, NowTone } from "./nowViewTypes.ts"
import { shownTaskLog, TASK_LOG_GLYPHS } from "./taskLog.ts"
import { canOfferTaskRetry } from "./taskRetryHistory.ts"
import { INTEGRATION_CARD } from "./taskStages.ts"

/** What an approval card says of itself and of where the plan waits. */
const APPROVAL_CAUSE = "Nothing is implemented until you approve. The plan waits on its own branch."
const APPROVAL_CAUSE_MANY =
  "Nothing is implemented until you approve. The plans wait on their own branch."
const APPROVAL_CAUSE_UNWATCHED =
  "The settings approve it by themselves, but only while the watch runs. Approve it here, or start the watch."
const APPROVAL_CAUSE_AUTOMATIC =
  "No manual approval needed. The watch checks the plan when it reaches this item."
const APPROVAL_CAUSE_PROVING = `Its report arrives in the conversation when it settles. /${STOP_COMMAND_NAME} stops it.`

/** What a run that ended without settling says, since it left no cause of its own. */
const INTERRUPTED_CAUSE = "the run ended before it finished; resume it to continue"

/** The title of a card for a run that waits for a person, by the run's state. */
const NEEDS_TITLES: Readonly<Record<string, string>> = {
  failed: "Run failed",
  unreadable: "Checkpoint unreadable",
  stopped: "Run stopped",
  interrupted: "Run interrupted",
  "lock unverified": "Run lock unverified",
}

/**
 * Who approves a batch: `you`, a person, as the settings say; `unwatched`, the settings approve an
 * item's plan by themselves but no watch looks at it; `intake-unreadable`, the watch's intake
 * queue is unreadable; `automatic`, the watch queues it for approval; `proving`, an approval
 * is under way in the background; `refused`, the watch's own approval was refused; `changed`, the
 * branch moved after its review.
 */
type ApprovalWay =
  "you" | "unwatched" | "intake-unreadable" | "automatic" | "proving" | "refused" | "changed"

/** The title of a card for a run whose automatic repair spent its limit. */
const GAVE_UP_TITLE = "Run failed · repair gave up"

/** A batch of plans that awaits approval: its plans, the argument that approves it and what was left out. */
interface ApprovalBatch {
  readonly plans: readonly DashboardPlan[]
  readonly target: string
  readonly way: ApprovalWay
  readonly item?: string
  readonly tasks: number
  readonly left: number
  /** How long the batch has waited for approval, as an age, when a time is known. */
  readonly waited?: string
  /** Why the watch's own approval was refused. */
  readonly cause?: string
}

/** The title, tone and cause of an approval card by who approves. */
const APPROVAL_WORDS: Readonly<
  Record<ApprovalWay, { title: string; tone: NowTone; cause?: string }>
> = {
  you: { title: "Approve the plan", tone: "wait" },
  unwatched: { title: "Approve the plan", tone: "wait", cause: APPROVAL_CAUSE_UNWATCHED },
  "intake-unreadable": {
    title: "Automatic approval waiting",
    tone: "wait",
    cause:
      "The watch cannot approve this item until its intake queue can be read. You can approve the plan here.",
  },
  automatic: {
    title: "Automatic approval enabled",
    tone: "wait",
    cause: APPROVAL_CAUSE_AUTOMATIC,
  },
  proving: { title: "Approval under way", tone: "work", cause: APPROVAL_CAUSE_PROVING },
  refused: { title: "Automatic approval refused", tone: "failed" },
  changed: { title: "Review the plan again", tone: "wait" },
}

/** The actions of an approval card: the approval itself while a person approves, and the plan to open when it has one. */
function approvalActions(batch: ApprovalBatch): NowAction[] {
  const [first] = batch.plans
  const named = { ...(first !== undefined && { plan: first.slug }) }
  const actions: NowAction[] = []
  if (batch.way === "changed" && first !== undefined) {
    actions.push({
      kind: "repair",
      label: "review it",
      primary: true,
      target: proposalRepairTarget(first),
    })
  }
  if (
    batch.way === "you" ||
    batch.way === "unwatched" ||
    batch.way === "intake-unreadable" ||
    batch.way === "refused"
  ) {
    actions.push({
      kind: "approve",
      label: "approve",
      primary: true,
      target: batch.target,
      ...named,
      ...(batch.plans.length === 1 && { start: true as const }),
    })
  }
  if (first !== undefined) {
    actions.push({ kind: "plans", label: "open the plan", primary: false, plan: first.slug })
  }
  return actions
}

/** The card of a batch of plans that waits for a person's approval, or for the approval that is under way. */
function approvalCard(batch: ApprovalBatch): NowCard {
  const [first] = batch.plans
  const slug = first?.slug
  const many = batch.plans.length > 1
  let subtitle = slug
  let cause = APPROVAL_CAUSE
  if (many) {
    subtitle = `${countOf(batch.plans.length, "plan")} on one branch`
    cause = APPROVAL_CAUSE_MANY
  }
  let left: string | undefined
  if (batch.left > 0) {
    left = `${countOf(batch.left, "sub-item")} left out`
  }
  const words = APPROVAL_WORDS[batch.way]
  return {
    id: `approve:${batch.target}`,
    tone: words.tone,
    title: words.title,
    ...(subtitle !== undefined && { subtitle }),
    ...(slug !== undefined && { plan: slug }),
    ...(batch.item !== undefined && { item: batch.item }),
    ...(batch.waited !== undefined && { clock: batch.waited }),
    stage: "approve",
    who: dotted([countOf(batch.tasks, "task"), left]),
    cause: oneLine(batch.cause ?? words.cause ?? cause, NOW_CAUSE_CHARACTERS),
    agents: [],
    moreAgents: 0,
    log: [],
    actions: approvalActions(batch),
  }
}

/** The title of the card of a run that waits for a person. */
function needsTitle(plan: DashboardPlan): string {
  if (repairGaveUp(plan)) {
    if (plan.execution === "not started") {
      return "Start refused · repair stopped"
    }
    return GAVE_UP_TITLE
  }
  return NEEDS_TITLES[plan.execution] ?? "Run needs you"
}

/** The cause a run that waits for a person gave, or undefined when it gave none. */
function knownCause(plan: DashboardPlan): string | undefined {
  return runReason(plan.lockError, plan.checkpoint, plan.readError) ?? plan.checkpointError
}

/** The cause a run that waits for a person gives, on one bounded line. */
function needsCause(plan: DashboardPlan): string {
  const hold = plan.automaticRepairStop
  const failure = knownCause(plan)
  if (hold?.outcome) {
    let count = ""
    if (hold.judged !== undefined) {
      count = `${countOf(hold.judged, "repair")}. `
    }
    if (!failure || failure === hold.outcome) {
      return oneLine(count + hold.outcome, NOW_CAUSE_CHARACTERS)
    }
    const blocker = oneLine(hold.outcome, NOW_CAUSE_CHARACTERS / 2)
    return oneLine(`${count}${blocker} Run failure: ${failure}`, NOW_CAUSE_CHARACTERS)
  }
  return oneLine(failure ?? INTERRUPTED_CAUSE, NOW_CAUSE_CHARACTERS)
}

/** The actions of a run that waits for a person: resume it, retry its failed task, open a log, stop a run that may be live. */
function needsActions(plan: DashboardPlan, scope: TaskScope): NowAction[] {
  if (plan.execution === "not started") {
    if (runRefusal(plan)) {
      return []
    }
    return [{ kind: "start", label: "start", primary: true, plan: plan.slug }]
  }
  const [failed] = scope.failed
  const actions: NowAction[] = []
  if (runRefusal(plan) === undefined && !blockedByExhaustedRetries(scope)) {
    actions.push({ kind: "resume", label: "resume", primary: true, plan: plan.slug })
  }
  if (failed !== undefined && canOfferTaskRetry(plan, failed.task)) {
    actions.push(retryAction(scope, failed))
  }
  actions.push({
    kind: "log",
    label: "open its log",
    primary: false,
    plan: plan.slug,
    task: failed?.task.id ?? INTEGRATION_CARD,
  })
  if (canRequestStop(plan)) {
    actions.push({ kind: "stop", label: "stop", primary: false, plan: plan.slug })
  }
  return actions
}

/** The newest log lines of the card of the failed task, else of the integration, for a run that stopped. */
function needsLog(scope: TaskScope, ctx: NowContext): string[] {
  const cards = ctx.runs.get(scope.plan.slug)?.record?.cards
  const card = cards?.[scope.failed[0]?.task.id ?? INTEGRATION_CARD]
  return shownTaskLog(card?.log)
    .slice(-2)
    .map((line) => `${TASK_LOG_GLYPHS[line.kind]} ${oneLine(line.text, NOW_CAUSE_CHARACTERS)}`)
}

/** The card of a run that failed, was interrupted or stopped for a cause that is not a person's request. */
function needsCard(scope: TaskScope, ctx: NowContext, step: NowStep): NowCard {
  const { plan } = scope
  const [failed] = scope.failed
  const saved = plan.checkpoint?.updatedAt
  const resting = plan.execution !== "lock unverified"
  const retryNote = failed && failedRetryNote(scope, failed)
  let cause = needsCause(plan)
  if (retryNote !== undefined) {
    cause = oneLine(`${retryNote} ${cause}`, NOW_CAUSE_CHARACTERS)
  }
  return {
    id: `${plan.slug}/needs`,
    tone: "failed",
    title: needsTitle(plan),
    subtitle: plan.slug,
    plan: plan.slug,
    task: failed?.task.id ?? INTEGRATION_CARD,
    ...(scope.item !== undefined && { item: scope.item }),
    ...(saved !== undefined && resting && { clock: ageText(ctx.now, saved) }),
    stage: step,
    ...(failed !== undefined && { who: taskName(failed) }),
    cause,
    agents: [],
    moreAgents: 0,
    log: needsLog(scope, ctx),
    actions: needsActions(plan, scope),
  }
}

export type { ApprovalBatch, ApprovalWay }
export { approvalCard, knownCause, needsCard, needsCause }

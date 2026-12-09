/**
 * The cards of the work that needs a person in the Now view: a plan or proposal that awaits approval,
 * and a run that failed, was interrupted or stopped for a cause that is not a person's stop request.
 * Each carries the actions its commands already implement.
 */
import { countOf } from "./countText.ts"
import { canRequestStop, runReason, runRefusal } from "./dashboardRun.ts"
import type { DashboardPlan } from "./dashboardTypes.ts"
import { NOW_CAUSE_CHARACTERS } from "./nowViewBounds.ts"
import type { NowContext } from "./nowViewContext.ts"
import { failedFact, type TaskScope, taskName } from "./nowViewTasks.ts"
import { ageText, dotted, oneLine } from "./nowViewText.ts"
import type { NowAction, NowCard, NowStep } from "./nowViewTypes.ts"
import { shownTaskLog, TASK_LOG_GLYPHS } from "./taskLog.ts"
import { INTEGRATION_CARD } from "./taskStages.ts"

/** What an approval card says of itself and of where the plan waits. */
const APPROVAL_CAUSE = "Nothing is implemented until you approve. The plan waits on its own branch."
const APPROVAL_CAUSE_MANY =
  "Nothing is implemented until you approve. The plans wait on their own branch."

/** What a run that ended without settling says, since it left no cause of its own. */
const INTERRUPTED_CAUSE = "the run ended before it finished; resume it to continue"

/** The title of a card for a run that waits for a person, by the run's state. */
const NEEDS_TITLES: Readonly<Record<string, string>> = {
  failed: "Run failed",
  stopped: "Run stopped",
  interrupted: "Run interrupted",
  "lock unverified": "Run lock unverified",
}

/** A batch of plans that awaits approval: its plans, the argument that approves it and what was left out. */
interface ApprovalBatch {
  readonly plans: readonly DashboardPlan[]
  readonly target: string
  readonly item?: string
  readonly tasks: number
  readonly left: number
  /** How long the batch has waited for approval, as an age, when a time is known. */
  readonly waited?: string
}

/** The card of a batch of plans that waits for a person's approval, with its two actions. */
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
  const named = { ...(slug !== undefined && { plan: slug }) }
  const actions: NowAction[] = [
    { kind: "approve", label: "approve", primary: true, target: batch.target, ...named },
    { kind: "plans", label: "open the plan", primary: false, ...named },
  ]
  return {
    id: `approve:${batch.target}`,
    tone: "wait",
    title: "Approve the plan",
    ...(subtitle !== undefined && { subtitle }),
    ...(slug !== undefined && { plan: slug }),
    ...(batch.item !== undefined && { item: batch.item }),
    ...(batch.waited !== undefined && { clock: batch.waited }),
    stage: "approve",
    who: dotted([countOf(batch.tasks, "task"), left]),
    cause,
    agents: [],
    moreAgents: 0,
    log: [],
    actions,
  }
}

/** The cause a run that waits for a person gave, or undefined when it gave none. */
function knownCause(plan: DashboardPlan): string | undefined {
  return runReason(plan.lockError, plan.checkpoint, plan.readError) ?? plan.checkpointError
}

/** The cause a run that waits for a person gives, on one bounded line. */
function needsCause(plan: DashboardPlan): string {
  return oneLine(knownCause(plan) ?? INTERRUPTED_CAUSE, NOW_CAUSE_CHARACTERS)
}

/** The actions of a run that waits for a person: resume it, retry its failed task, open a log, stop a run that may be live. */
function needsActions(plan: DashboardPlan, scope: TaskScope): NowAction[] {
  const failed = failedFact(scope)
  const actions: NowAction[] = []
  if (runRefusal(plan) === undefined) {
    actions.push({ kind: "resume", label: "resume", primary: true, plan: plan.slug })
  }
  if (failed !== undefined) {
    actions.push({
      kind: "retry",
      label: `retry ${failed.tag}`,
      primary: false,
      plan: plan.slug,
      task: failed.task.id,
    })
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
  const card = cards?.[failedFact(scope)?.task.id ?? INTEGRATION_CARD]
  return shownTaskLog(card?.log)
    .slice(-2)
    .map((line) => `${TASK_LOG_GLYPHS[line.kind]} ${oneLine(line.text, NOW_CAUSE_CHARACTERS)}`)
}

/** The card of a run that failed, was interrupted or stopped for a cause that is not a person's request. */
function needsCard(scope: TaskScope, ctx: NowContext, step: NowStep): NowCard {
  const { plan } = scope
  const failed = failedFact(scope)
  const saved = plan.checkpoint?.updatedAt
  const resting = plan.execution !== "lock unverified"
  return {
    id: `${plan.slug}/needs`,
    tone: "failed",
    title: NEEDS_TITLES[plan.execution] ?? "Run needs you",
    subtitle: plan.slug,
    plan: plan.slug,
    ...(scope.item !== undefined && { item: scope.item }),
    ...(saved !== undefined && resting && { clock: ageText(ctx.now, saved) }),
    stage: step,
    ...(failed !== undefined && { who: taskName(failed) }),
    cause: needsCause(plan),
    agents: [],
    moreAgents: 0,
    log: needsLog(scope, ctx),
    actions: needsActions(plan, scope),
  }
}

export type { ApprovalBatch }
export { approvalCard, knownCause, needsCard, needsCause }

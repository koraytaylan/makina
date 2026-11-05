/** Plan amendment escalations: an integration campaign's protected-record findings and a task's plan-contract blocker, each escalated once to a fresh architect. */
import { checkoutState } from "./checkoutSnapshot.ts"
import { saveCheckpoint } from "./checkpoint.ts"
import type { Checkpoint, IntegrationProgress, TaskCheckpoint } from "./checkpointTypes.ts"
import { excerpt, MAX_ROLE_SUMMARY_CHARACTERS } from "./excerpt.ts"
import type { FactoryDeps, IntegrationRound, LandingSerializer } from "./factoryTypes.ts"
import { assertIntegrationPacket } from "./integrationPacket.ts"
import { recordAmendmentEscalation, refundToolchainAmendment } from "./planAmendmentEscalation.ts"
import { amendWithRefund } from "./planAmendmentRun.ts"
import { inPathTree, planAuthorizationPath } from "./planPaths.ts"
import { planAmendmentPacket, taskPlanAmendmentPacket } from "./promptsAmendment.ts"
import { roleMilestone } from "./sessionActivity.ts"
import type { FactoryConfig, Finding, Plan } from "./types.ts"
import { findingPath } from "./verdict.ts"

/**
 * One architect-authorized amendment escalation per task: it carries the task's
 * whole failure history, so a second plan blocker on the same task fails it.
 * An integration campaign instead allows as many escalations as its
 * non-converging round cap ({@link integrationAmendmentLimit}), because an
 * amendment or a later fix can itself leave the record contradicting the code.
 */
const MAX_PLAN_AMENDMENT_ATTEMPTS = 1
/** Trailing separators on a checkout path, so a finding inside it is relativized exactly once. */
const TRAILING_SEPARATOR_PATTERN = /\/+$/u
/**
 * Plan amendment escalations one integration campaign may spend: the same cap
 * as its consecutive non-converging rounds, so each amendment's own errors can
 * still be corrected while the round ceiling bounds the campaign.
 */
function integrationAmendmentLimit(config: FactoryConfig): number {
  return Math.max(1, config.integrationReviewIterations)
}

/**
 * Escalate every protected-record finding of one review, together, to one
 * authorized plan amendment architect.
 */
async function protectedRecordBlock(options: {
  deps: FactoryDeps
  checkpoint: Checkpoint
  integrationWorktree: string
  round: number
  blocking: Finding[]
  progress: IntegrationProgress
}): Promise<IntegrationRound | undefined> {
  const { deps, checkpoint, integrationWorktree, round, blocking, progress } = options
  const protectedFindings = blocking.filter((candidate) =>
    findingTouchesPlanRecord(candidate, deps.plan.relPath, integrationWorktree),
  )
  if (protectedFindings.length === 0) {
    return undefined
  }
  const title = protectedFindingsTitle(protectedFindings)
  const limit = integrationAmendmentLimit(deps.config)
  if ((progress.amendmentAttempts ?? 0) >= limit) {
    return blockedPlanAmendment(
      deps,
      round,
      title,
      `the integration campaign already spent its ${limit} plan amendment escalation(s)`,
    )
  }
  const before = await checkoutState(integrationWorktree)
  await recordAmendmentEscalation({ deps, checkpoint, round, progress }, title)
  const packet = planAmendmentPacket({
    planRelPath: deps.plan.relPath,
    round,
    findings: protectedFindings,
    authorizationPath: planAuthorizationPath(integrationWorktree, deps.plan.relPath),
  })
  assertIntegrationPacket(packet)
  const amended = await amendWithRefund(
    { deps, checkpoint, integrationWorktree, before },
    {
      title: `Architect: plan amendment — round ${round}`,
      packet,
      commitMessage: `docs(plan): record architect-authorized amendment for round ${round}`,
      subject: "findings",
    },
    () => {
      progress.amendmentAttempts = Math.max(0, (progress.amendmentAttempts ?? 0) - 1)
    },
  )
  if (amended.rejected) {
    return blockedPlanAmendment(deps, round, title, amended.rejected)
  }
  if (amended.plan) {
    return {
      kind: "amend",
      detail: `round ${round}: architect recorded an authorized plan-record amendment for "${title}"; fresh gates and independent review follow`,
      plan: amended.plan,
    }
  }
  return blockedPlanAmendment(deps, round, title, noAmendmentReason(amended.report))
}

/** Why an escalation ended without an amendment, quoting the architect's bounded report. */
function noAmendmentReason(report: string): string {
  let choice: string
  if (report.trim()) {
    choice = `: ${excerpt(report, MAX_ROLE_SUMMARY_CHARACTERS)}`
  } else {
    choice = ""
  }
  return `the architect made no authorized plan-record change${choice}`
}

/** The outcome of a task's plan-amendment escalation: the amended contract, or why none applies. */
type TaskPlanAmendment = { plan: Plan } | { blocked: string }

/**
 * Escalate a task's plan-contract blocker, once per task, to a fresh
 * plan-amendment architect in the integration checkout. The architect judges
 * the blocker against the approved records and either records its own
 * authorization and amends the record, or leaves it untouched. The host judges
 * the amendment exactly as an integration amendment, commits it on the plan
 * branch inside the landing chain and moves the approved plan revision to it.
 */
async function amendPlanForTask(options: {
  deps: FactoryDeps
  checkpoint: Checkpoint
  taskId: string
  taskWorktree: string
  tstate: TaskCheckpoint
  evidence: string
  serialized: LandingSerializer
}): Promise<TaskPlanAmendment> {
  const { deps, checkpoint, taskId, taskWorktree, tstate, evidence, serialized } = options
  if ((tstate.amendmentAttempts ?? 0) >= MAX_PLAN_AMENDMENT_ATTEMPTS) {
    return { blocked: "the task already spent its one architect-authorized amendment escalation" }
  }
  const { integrationWorktree } = checkpoint
  const escalation = `task ${taskId}: the approved plan contract blocks the task; escalating one plan amendment to the architect`
  tstate.amendmentAttempts = (tstate.amendmentAttempts ?? 0) + 1
  await saveCheckpoint(deps.root, checkpoint)
  deps.log(escalation)
  await roleMilestone(deps.api, deps.invokingSessionID, escalation, {
    task: taskId,
    stage: "architect",
    amendment: true,
  })
  const packet = taskPlanAmendmentPacket({
    planRelPath: deps.plan.relPath,
    taskId,
    taskWorktree,
    evidence,
    authorizationPath: planAuthorizationPath(integrationWorktree, deps.plan.relPath),
  })
  const amended = await serialized(async () =>
    amendWithRefund(
      {
        deps,
        checkpoint,
        integrationWorktree,
        before: await checkoutState(integrationWorktree),
      },
      {
        title: `Architect: plan amendment — task ${taskId}`,
        packet,
        commitMessage: `docs(plan): record architect-authorized amendment for task ${taskId}`,
        subject: "blocker",
        // The packet sends the architect to the blocked task's preserved implementation.
        readable: [taskWorktree],
      },
      () => {
        tstate.amendmentAttempts = Math.max(0, (tstate.amendmentAttempts ?? 0) - 1)
      },
    ),
  )
  if (amended.rejected) {
    return { blocked: amended.rejected }
  }
  if (amended.plan) {
    deps.log(`task ${taskId}: architect recorded an authorized plan-record amendment`)
    await refundToolchainAmendment(deps, checkpoint, { taskId, tstate, amended: amended.plan })
    return { plan: amended.plan }
  }
  return { blocked: noAmendmentReason(amended.report) }
}
/**
 * Name every protected-record finding of one review for host log, milestone
 * and report detail: a lone finding keeps its own title, while several are
 * counted and listed by title. The amendment packet itself carries the full
 * findings, so this label never stands in for them.
 */
function protectedFindingsTitle(findings: Finding[]): string {
  const [only] = findings
  if (only && findings.length === 1) {
    return only.title
  }
  return `${findings.length} protected plan-record findings: ${findings.map((finding) => finding.title).join("; ")}`
}

/** Leave the plan untouched and require a stopped-run repair for the change the architect could not make. */
async function blockedPlanAmendment(
  deps: FactoryDeps,
  round: number,
  title: string,
  reason: string,
): Promise<IntegrationRound> {
  const detail = `round ${round}: review requires a protected plan-record change (${title}); ${reason}; authorized stopped-run repair is required instead of another integration fix`
  deps.log(detail)
  await roleMilestone(deps.api, deps.invokingSessionID, detail, {
    stage: "review",
    round,
    protectedRecord: true,
  })
  return { kind: "blocked", detail }
}
/**
 * A finding the reviewer flagged as requiring a protected plan-record change,
 * or whose file lies in the protected plan record, cannot be fixed by an
 * integration role. Without the flag only the finding's file is judged, with
 * the same locator stripping and normalization that groups fix batches, and
 * with a path-segment boundary: a note that merely cites a plan criterion, or a
 * sibling plan whose directory shares the prefix, is an ordinary finding for
 * the fix pass, where plan-record edits are still restored and a
 * non-converging pass fails closed. An absolute path inside the integration
 * checkout is judged relative to it.
 */
function findingTouchesPlanRecord(
  finding: Finding,
  planRelPath: string,
  integrationWorktree?: string,
): boolean {
  if (finding.planRecord) {
    return true
  }
  const path = findingPath(finding)
  const checkout = integrationWorktree?.replace(TRAILING_SEPARATOR_PATTERN, "")
  let relative: string
  if (checkout && path.startsWith(`${checkout}/`)) {
    relative = path.slice(checkout.length + 1)
  } else {
    relative = path
  }
  return inPathTree(relative, planRelPath)
}

export type { TaskPlanAmendment }
export { amendPlanForTask, findingTouchesPlanRecord, protectedFindingsTitle, protectedRecordBlock }

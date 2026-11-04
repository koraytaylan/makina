import { extname, join } from "node:path"
import { isDeepStrictEqual } from "node:util"
import { type CheckoutState, checkoutState, restoreCheckout } from "./checkoutSnapshot.ts"
import { saveCheckpoint } from "./checkpoint.ts"
import { compareCodeUnits } from "./compare.ts"
import { errorMessage } from "./errorMessage.ts"
import { excerpt, MAX_ROLE_SUMMARY_CHARACTERS } from "./excerpt.ts"
import { MAX_SCOPE_SESSION_RESTARTS, runArchitectScope } from "./factoryArchitect.ts"
import { branchLabel, resolvedRoleModel } from "./factoryContext.ts"
import {
  isRecoverableRoleSession,
  roleSessionLossLabel,
  roleTurnOptions,
} from "./factoryRoleSessions.ts"
import { implementingArchitectRules } from "./factoryRoles.ts"
import { IntegrationReviewStoppedError, runStopRequested } from "./factoryStop.ts"
import type { FactoryDeps, IntegrationRound, LandingSerializer } from "./factoryTypes.ts"
import { git, gitOk, shortOid, WITHOUT_HOOKS } from "./git.ts"
import { currentBranch, revParse } from "./gitRepository.ts"
import { diffNameOnly, hasStagedChanges } from "./gitStatus.ts"
import { REGULAR_FILE_MODES, type TreeEntry, treeEntries } from "./gitTree.ts"
import { assertIntegrationPacket } from "./integrationPacket.ts"
import { parseJsonText } from "./jsonSpans.ts"
import { loadPlan } from "./plan.ts"
import { readFrontmatter } from "./planFrontmatter.ts"
import { inPathTree, planAuthorizationPath, planAuthorizationRelPath } from "./planPaths.ts"
import { restorePlanRecord } from "./planRecord.ts"
import {
  amendmentCorrectionPacket,
  planAmendmentPacket,
  taskPlanAmendmentPacket,
} from "./prompts.ts"
import { executionPathVariables } from "./runShell.ts"
import { mapBounded } from "./sequential.ts"
import { isSessionLostError, promptAndExtract, roleMilestone } from "./sessions.ts"
import { toolchainIssues } from "./toolchains.ts"
import type {
  Checkpoint,
  FactoryConfig,
  Finding,
  IntegrationProgress,
  Plan,
  TaskCheckpoint,
} from "./types.ts"
import { findingPath } from "./verdict.ts"

/**
 * One architect-authorized amendment escalation per task: it carries the task's
 * whole failure history, so a second plan blocker on the same task fails it.
 * An integration campaign instead allows as many escalations as its
 * non-converging round cap ({@link integrationAmendmentLimit}), because an
 * amendment or a later fix can itself leave the record contradicting the code.
 */
const MAX_PLAN_AMENDMENT_ATTEMPTS = 1

/** Toolchain-only amendments a task may have refunded before one counts as its escalation. */
const MAX_TOOLCHAIN_AMENDMENTS = 3

/** Trailing separators on a checkout path, so a finding inside it is relativized exactly once. */
const TRAILING_SEPARATOR_PATTERN = /\/+$/u

/** Largest tracked JSON file the host parses when matching it against a plan-record file. */
const MAX_RECORD_COPY_JSON_BYTES = 1_048_576

/** Bounded Git fan-out while matching record copies: a repository may track thousands of files. */
const RECORD_COPY_CONCURRENCY = 8

/** Extension of files compared as JSON values, so a differently formatted copy still matches. */
const JSON_EXTENSION = ".json"

/** Marks a blob that does not parse as JSON. */
const NOT_JSON = Symbol("not JSON")

/** Git's literal-pathspec switch: repository paths are never read as glob patterns. */
const LITERAL_PATHSPECS = "--literal-pathspecs"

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
 * A plan's approved contract without its toolchains: what it requires, not where it was loaded from
 * or how far the run has progressed (plan and task status, landings).
 */
function contractWithoutToolchains(plan: Plan): object {
  const { toolchains: _toolchains, dir: _dir, status: _status, scope, tasks, ...contract } = plan
  // The scope text carries the PLAN.md frontmatter, whose other keys are already parsed fields.
  const { toolchains: _declared, status: _planStatus, ...meta } = readFrontmatter(scope)?.meta ?? {}
  return {
    ...contract,
    scope: readFrontmatter(scope)?.body ?? scope,
    meta,
    tasks: tasks.map(({ status: _taskStatus, mergedAs: _mergedAs, ...task }) => task),
  }
}

/** Whether `amended` differs from `previous` in its toolchains alone. */
function onlyToolchainsChanged(previous: Plan, amended: Plan): boolean {
  return (
    !isDeepStrictEqual(previous.toolchains, amended.toolchains) &&
    isDeepStrictEqual(contractWithoutToolchains(previous), contractWithoutToolchains(amended))
  )
}

/**
 * Refund the task's escalation when its amendment only added toolchains: a missing program is the
 * environment, not the approved contract, so it must not leave a later real contract blocker
 * without its one amendment. At most {@link MAX_TOOLCHAIN_AMENDMENTS} are refunded per task.
 */
async function refundToolchainAmendment(
  deps: FactoryDeps,
  checkpoint: Checkpoint,
  input: { taskId: string; tstate: TaskCheckpoint; amended: Plan },
): Promise<void> {
  const { taskId, tstate, amended } = input
  const refunded = tstate.toolchainAmendments ?? 0
  if (refunded >= MAX_TOOLCHAIN_AMENDMENTS || !onlyToolchainsChanged(deps.plan, amended)) {
    return
  }
  tstate.toolchainAmendments = refunded + 1
  tstate.amendmentAttempts = Math.max(0, (tstate.amendmentAttempts ?? 0) - 1)
  await saveCheckpoint(deps.root, checkpoint)
  deps.log(
    `task ${taskId}: the amendment only added toolchains, so the task keeps its contract amendment`,
  )
}

/** One escalation's packet, session title, host commit message and replacement-log subject. */
interface AmendmentRequest {
  title: string
  packet: string
  commitMessage: string
  subject: string
  /** Trees outside the integration checkout the architect reads, never writes. */
  readable?: readonly string[]
}

/** The integration checkout one escalation amends and its clean pre-escalation state. */
interface AmendmentScope {
  deps: FactoryDeps
  checkpoint: Checkpoint
  integrationWorktree: string
  before: CheckoutState
}

/** Run one amendment architect, refunding the spent escalation when its result was never judged. */
async function amendWithRefund(
  scope: AmendmentScope,
  request: AmendmentRequest,
  refund: () => void,
): Promise<PlanAmendmentResult> {
  try {
    return await amendApprovedPlan(scope, request)
  } catch (error) {
    await refundInterruptedEscalation(scope, error, refund)
    throw error
  }
}

/**
 * Spend one of the campaign's amendment escalations and announce it; the in-flight action
 * is persisted first so a thrown amendment failure still names it.
 */
async function recordAmendmentEscalation(
  options: {
    deps: FactoryDeps
    checkpoint: Checkpoint
    round: number
    progress: IntegrationProgress
  },
  title: string,
): Promise<void> {
  const { deps, checkpoint, round, progress } = options
  const escalation = `round ${round}: review requires a protected plan-record change (${title}); escalating one plan amendment to the architect`
  progress.amendmentAttempts = (progress.amendmentAttempts ?? 0) + 1
  progress.lastDetail = escalation
  await saveCheckpoint(deps.root, checkpoint)
  deps.log(escalation)
  await roleMilestone(deps.api, deps.invokingSessionID, escalation, {
    stage: "review",
    round,
    protectedRecord: true,
    amendment: true,
  })
}

/**
 * A host boundary violation by the amendment architect that the host could not
 * undo; it always keeps the escalation spent.
 */
class PlanAmendmentBoundaryError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "PlanAmendmentBoundaryError"
  }
}

/**
 * Refund the escalation when the amendment was never judged: the
 * architect's session was lost after its in-call replacements were used up, or
 * a run stop interrupted it. The pre-escalation checkout is restored first, so
 * no partial amendment survives into the restarted round or a resumed run; the
 * refund is persisted only when that restore is verified. A boundary violation
 * or any other failure keeps the escalation spent, so the campaign's limit
 * still holds and a misbehaving architect cannot loop.
 */
async function refundInterruptedEscalation(
  scope: AmendmentScope,
  error: unknown,
  refund: () => void,
): Promise<void> {
  const { deps, checkpoint, integrationWorktree, before } = scope
  if (error instanceof PlanAmendmentBoundaryError) {
    return
  }
  const interrupted =
    isSessionLostError(error) ||
    error instanceof IntegrationReviewStoppedError ||
    (await runStopRequested(deps))
  if (!interrupted) {
    return
  }
  if (!(await restoreCheckout(integrationWorktree, before, { allowDetached: false }))) {
    return
  }
  refund()
  await saveCheckpoint(deps.root, checkpoint)
  deps.log(
    `amendment escalation interrupted before the architect's result was judged (${errorMessage(error)}); the escalation is refunded and the checkout restored to ${shortOid(before.head)}`,
  )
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
 * An amendment architect's result: `plan` is the committed amended contract,
 * absent when nothing changed; `rejected` names a refused edit that was
 * discarded uncommitted.
 */
interface PlanAmendmentResult {
  plan?: Plan
  report: string
  rejected?: string
}

/**
 * Run one architect in the integration checkout and commit only an authorized
 * plan-record change. Every replacement architect is judged against the same
 * pre-escalation checkout `before`, so a commit by a lost predecessor is
 * still caught.
 */
function amendApprovedPlan(
  scope: AmendmentScope,
  request: AmendmentRequest,
): Promise<PlanAmendmentResult> {
  const { deps, integrationWorktree } = scope
  // A vanished amendment architect is replaced with the same request. The
  // shell-capable architect is interrupted before its checkout is judged, so it
  // cannot keep mutating it; an unconfirmed finish fails before any settle or commit.
  return runArchitectScope(deps, {
    signal: deps.signal,
    title: request.title,
    directory: integrationWorktree,
    readable: request.readable,
    permissions: implementingArchitectRules(),
    model: resolvedRoleModel(deps.config, "architect"),
    turn: async (sessionId) => {
      const options = roleTurnOptions(deps, deps.signal)
      const report = await promptAndExtract(deps.api, sessionId, request.packet, options)
      const rejected = await correctableRejection(scope)
      if (rejected === undefined) {
        return report
      }
      const authorization = planAuthorizationPath(integrationWorktree, deps.plan.relPath)
      const correction = amendmentCorrectionPacket(rejected, authorization)
      return promptAndExtract(deps.api, sessionId, correction, options)
    },
    onSuccess: (report) => settlePlanAmendment(scope, request.commitMessage, report),
    restartable: isRecoverableRoleSession,
    restartLog: (error, attempt) =>
      `plan amendment architect session ${roleSessionLossLabel(error)} (${attempt + 1}/${MAX_SCOPE_SESSION_RESTARTS}); starting a fresh architect with the same ${request.subject}`,
  })
}

/**
 * Judge an amendment architect's finished turn against the host boundaries:
 * the branch and HEAD must not move, edits must stay inside the plan record
 * and its tracked copies (see {@link amendmentBoundary}), every amendment must
 * be recorded in a non-blank authorization record, every copy must keep
 * matching its source, and
 * the amended record must load with the same task ids and runnable set (see
 * {@link judgeStagedAmendment}); only then does the host
 * commit the change, move the approved plan revision to it and return the
 * amended plan that later rounds must judge against. A moved checkout or an
 * edit outside the record is discarded by restoring `before` and refused
 * uncommitted, so no smuggled edit survives for a later resume to preserve.
 */
async function settlePlanAmendment(
  scope: AmendmentScope,
  commitMessage: string,
  report: string,
): Promise<PlanAmendmentResult> {
  const { deps, checkpoint, integrationWorktree, before } = scope
  const { plan } = deps
  const moved = await movedCheckout(integrationWorktree, before)
  if (moved) {
    return discardBoundaryViolation(integrationWorktree, before, report, moved)
  }
  const boundary = await amendmentBoundary(integrationWorktree, plan.relPath)
  if ("violation" in boundary) {
    return discardBoundaryViolation(integrationWorktree, before, report, boundary.violation)
  }
  const amended = await judgeStagedAmendment(scope, boundary.copies)
  if (amended === undefined) {
    return { report }
  }
  if ("rejected" in amended) {
    return { report, rejected: amended.rejected }
  }
  await commitPlanAmendment(
    integrationWorktree,
    [plan.relPath, ...boundary.copies.keys()],
    commitMessage,
  )
  checkpoint.planApproved = await revParse(integrationWorktree, "HEAD")
  await saveCheckpoint(deps.root, checkpoint)
  return { plan: amended.plan, report }
}

/**
 * Stage and judge the architect's plan-record change and its `copies` without
 * committing them: undefined when the record did not change, the amended plan
 * when it may be committed, or why it is refused, with the plan record and its
 * copies already restored to their approved state. A change must record
 * itself in the authorization record, keep every tracked copy matching, load,
 * and keep the run's task set.
 */
async function judgeStagedAmendment(
  scope: AmendmentScope,
  copies: RecordCopies,
): Promise<{ plan: Plan } | { rejected: string } | undefined> {
  const { deps, integrationWorktree } = scope
  const { plan } = deps
  const paths = [...copies.keys()]
  if (!(await stagePlanAmendment(integrationWorktree, plan.relPath, paths))) {
    await restoreRecordCopies(integrationWorktree, paths)
    return undefined
  }
  const rejected =
    (await unrecordedAmendment(integrationWorktree, plan.relPath)) ??
    (await staleRecordCopies(integrationWorktree, plan.relPath, copies))
  if (rejected !== undefined) {
    await discardStagedAmendment(integrationWorktree, plan.relPath, paths)
    return { rejected }
  }
  const amended = await loadAmendedPlan(integrationWorktree, plan, deps.config)
  if ("rejected" in amended) {
    await discardStagedAmendment(integrationWorktree, plan.relPath, paths)
  }
  return amended
}

/** Restore the plan record and its record copies to the approved revision. */
async function discardStagedAmendment(
  worktree: string,
  planRelPath: string,
  copies: string[],
): Promise<void> {
  await restorePlanRecord(worktree, planRelPath)
  await restoreRecordCopies(worktree, copies)
}

/**
 * Why the architect's finished first turn would be refused for a reason it can
 * still correct in the same session (an unrecorded, unloadable or task-set
 * changing amendment, or a stale record copy), with the refused edit already
 * discarded; undefined when settlement may judge it as is. A moved checkout or
 * an edit outside the plan record and its copies is a boundary violation that
 * settlement discards without a second turn.
 */
async function correctableRejection(scope: AmendmentScope): Promise<string | undefined> {
  const { deps, integrationWorktree, before } = scope
  if (await movedCheckout(integrationWorktree, before)) {
    return undefined
  }
  const boundary = await amendmentBoundary(integrationWorktree, deps.plan.relPath)
  if ("violation" in boundary) {
    return undefined
  }
  const judged = await judgeStagedAmendment(scope, boundary.copies)
  if (judged === undefined || !("rejected" in judged)) {
    return undefined
  }
  return judged.rejected
}

/**
 * Load the staged amended record as the run's new contract. An amendment may
 * change criteria, checks, setup and touches, but never which tasks exist or
 * which of them run: the checkpoint's task records, landings and completion
 * roll-up are keyed by that set, so a changed set fails closed.
 */
async function loadAmendedPlan(
  worktree: string,
  previous: Plan,
  config: FactoryConfig,
): Promise<{ plan: Plan } | { rejected: string }> {
  let amended: Plan
  try {
    amended = await loadPlan(join(worktree, previous.relPath))
  } catch (error) {
    return {
      rejected: `the amended plan record does not load (${errorMessage(error)}), so the amendment was discarded uncommitted`,
    }
  }
  amended.relPath = previous.relPath
  const changes = taskSetChanges(previous, amended)
  if (changes.length > 0) {
    return {
      rejected: `the amendment changed the plan's task set (${changes.join("; ")}), which only a stopped-run repair may change, so it was discarded uncommitted`,
    }
  }
  // An amendment may add a toolchain a blocked role needs, so what it adds must serve the run; a
  // problem the approved plan already had is not the amendment's, and never blocks it.
  const variables = await executionPathVariables()
  const approved = new Set(await toolchainIssues(previous, config, variables))
  const toolchains = (await toolchainIssues(amended, config, variables)).filter(
    (issue) => !approved.has(issue),
  )
  if (toolchains.length > 0) {
    return {
      rejected: `the amended plan's toolchains cannot serve the run (${toolchains.join("; ")}), so the amendment was discarded uncommitted`,
    }
  }
  return { plan: amended }
}

/** How `amended` changes `previous`'s slug, task ids or gated tasks, naming every affected id. */
function taskSetChanges(previous: Plan, amended: Plan): string[] {
  const ids = (plan: Plan, gated?: boolean): Set<string> =>
    new Set(
      plan.tasks
        .filter((task) => gated === undefined || task.gated === gated)
        .map((task) => task.id),
    )
  const listed = (label: string, from: Set<string>, without: Set<string>): string[] => {
    const missing = [...from].filter((id) => !without.has(id)).toSorted(compareCodeUnits)
    if (missing.length === 0) {
      return []
    }
    return [`${label} ${missing.join(", ")}`]
  }
  const changes: string[] = []
  if (amended.slug !== previous.slug) {
    changes.push(`renamed the plan ${previous.slug} to ${amended.slug}`)
  }
  return [
    ...changes,
    ...listed("removed or renamed task(s)", ids(previous), ids(amended)),
    ...listed("added task(s)", ids(amended), ids(previous)),
    ...listed("newly gated task(s)", ids(amended, true), ids(previous, true)),
    ...listed("newly runnable task(s)", ids(amended, false), ids(previous, false)),
  ]
}

/** Describe how the architect moved the checkout's branch or HEAD, or nothing when it did not. */
async function movedCheckout(worktree: string, before: CheckoutState): Promise<string | undefined> {
  const branch = await currentBranch(worktree)
  if (branch !== before.branch) {
    return `switched the integration checkout from ${branchLabel(before.branch)} to ${branchLabel(branch)}; only the host moves the plan branch`
  }
  const head = await revParse(worktree, "HEAD")
  if (head !== before.head) {
    return `moved HEAD from ${shortOid(before.head)} to ${shortOid(head)}; only the host commits amendments`
  }
  return undefined
}

/**
 * Undo a boundary violation by restoring the clean pre-escalation checkout and
 * refuse the amendment uncommitted; the escalation stays spent.
 * @throws {PlanAmendmentBoundaryError} When the checkout was not clean before
 *   the escalation or the verified restore fails, leaving it for stopped-run
 *   recovery (fail closed).
 */
async function discardBoundaryViolation(
  worktree: string,
  before: CheckoutState,
  report: string,
  violation: string,
): Promise<PlanAmendmentResult> {
  if (await restoreCheckout(worktree, before, { allowDetached: false })) {
    return {
      report,
      rejected: `the architect ${violation}, so the amendment was discarded uncommitted and the checkout restored to ${shortOid(before.head)}`,
    }
  }
  throw new PlanAmendmentBoundaryError(
    `Plan amendment architect ${violation}; the integration checkout could not be restored to ${shortOid(before.head)}, so it is left for stopped-run recovery`,
  )
}

/**
 * Every path a plan amendment changed outside the plan record. Paths are read
 * NUL-delimited and untrimmed, so quoted or whitespace-bearing names are judged
 * literally rather than as Git's display form.
 */
async function pathsOutsidePlanRecord(worktree: string, planRelPath: string): Promise<string[]> {
  const [modified, untracked] = await Promise.all([
    // Without rename pairing, a staged move into the record also lists its deleted source.
    diffNameOnly(worktree, ["--no-renames", "HEAD"]),
    gitOk(worktree, ["ls-files", "--others", "--exclude-standard", "-z"]),
  ])
  return [...modified, ...untracked.split("\0")]
    .filter(Boolean)
    .filter((path) => !inPathTree(path, planRelPath))
}

/**
 * Each tracked copy of a plan-record file, keyed by path, with every record
 * file it copied at the approved revision.
 */
type RecordCopies = Map<string, string[]>

/**
 * The outside-record paths an amendment changed, all of them tracked copies of
 * a plan-record file, or the boundary it crossed. A copy is a tracked regular
 * file whose approved content equals a record file's, byte for byte or as the
 * same JSON value: a derived artifact, such as a check manifest the project's
 * own gates read, that must change with its source. Any other path outside the
 * record would smuggle in implementation or evidence edits.
 */
async function amendmentBoundary(
  worktree: string,
  planRelPath: string,
): Promise<{ copies: RecordCopies } | { violation: string }> {
  const outside = await pathsOutsidePlanRecord(worktree, planRelPath)
  if (outside.length === 0) {
    return { copies: new Map() }
  }
  const head = await recordCopyTree(worktree, planRelPath)
  const changed = new Set(outside)
  const copies = await recordCopySources(
    head.outside.filter((entry) => changed.has(entry.path)),
    head.record,
    head.sameContent,
  )
  const smuggled = outside.filter((path) => !copies.has(path))
  if (smuggled.length > 0) {
    return { violation: `changed paths outside the plan record: ${smuggled.join(", ")}` }
  }
  return { copies }
}

/** The approved tree's regular files, split at the plan record, and a content matcher over them. */
interface RecordCopyTree {
  record: TreeEntry[]
  outside: TreeEntry[]
  sameContent: (left: TreeEntry | undefined, right: TreeEntry | undefined) => Promise<boolean>
}

/** List the approved revision's regular files for record-copy matching. */
async function recordCopyTree(worktree: string, planRelPath: string): Promise<RecordCopyTree> {
  const files = (await treeEntries(worktree, "HEAD", { recursive: true, sizes: true })).filter(
    regularFile,
  )
  return {
    record: files.filter((entry) => inPathTree(entry.path, planRelPath)),
    outside: files.filter((entry) => !inPathTree(entry.path, planRelPath)),
    sameContent: contentMatcher(worktree),
  }
}

/** Whether a tree entry is a regular file blob rather than a symlink, submodule or tree. */
function regularFile(entry: TreeEntry): boolean {
  return entry.type === "blob" && REGULAR_FILE_MODES.has(entry.mode)
}

/**
 * Compare two entries' contents: absent only matches absent, and otherwise
 * they match byte for byte, or as the same JSON value when both are bounded
 * `.json` files; each JSON blob is read and parsed at most once.
 */
function contentMatcher(worktree: string): RecordCopyTree["sameContent"] {
  const values = new Map<string, Promise<unknown>>()
  const value = (oid: string): Promise<unknown> => {
    const known = values.get(oid)
    if (known) {
      return known
    }
    const parsed = gitOk(worktree, ["cat-file", "blob", oid]).then(parsedJson)
    values.set(oid, parsed)
    return parsed
  }
  return async (left, right) => {
    if (left === undefined || right === undefined) {
      return left === right
    }
    if (left.oid === right.oid) {
      return true
    }
    if (!(boundedJson(left) && boundedJson(right))) {
      return false
    }
    const [first, second] = await Promise.all([value(left.oid), value(right.oid)])
    return first !== NOT_JSON && isDeepStrictEqual(first, second)
  }
}

/** Whether an entry is a `.json` file small enough to parse for a semantic comparison. */
function boundedJson(entry: TreeEntry): boolean {
  return (
    extname(entry.path) === JSON_EXTENSION &&
    entry.size !== undefined &&
    entry.size <= MAX_RECORD_COPY_JSON_BYTES
  )
}

/** The JSON value of `text`, or {@link NOT_JSON} when it is not JSON. */
function parsedJson(text: string): unknown {
  const value = parseJsonText(text)
  if (value === undefined) {
    return NOT_JSON
  }
  return value
}

/** Every candidate that copies at least one of `sources`, with all the sources it copies. */
async function recordCopySources(
  candidates: TreeEntry[],
  sources: TreeEntry[],
  sameContent: RecordCopyTree["sameContent"],
): Promise<RecordCopies> {
  const pairs = candidates.flatMap((copy) => sources.map((source) => ({ copy, source })))
  const matches = await mapBounded(pairs, RECORD_COPY_CONCURRENCY, ({ copy, source }) =>
    sameContent(copy, source),
  )
  const copies: RecordCopies = new Map()
  pairs.forEach(({ copy, source }, index) => {
    if (matches[index]) {
      copies.set(copy.path, [...(copies.get(copy.path) ?? []), source.path])
    }
  })
  return copies
}

/**
 * Why the staged amendment leaves a tracked record copy out of step, or nothing
 * when every copy still matches a source it copied: each copy of an amended
 * record file, and each copy the architect changed, must match one of its
 * sources in the staged tree and keep its file mode; a deleted source must
 * take its copies with it.
 */
async function staleRecordCopies(
  worktree: string,
  planRelPath: string,
  changedCopies: RecordCopies,
): Promise<string | undefined> {
  const head = await recordCopyTree(worktree, planRelPath)
  const amendedSources = new Set(
    await diffNameOnly(worktree, ["--cached", "--no-renames", "HEAD", "--", planRelPath]),
  )
  const copies = await recordCopySources(
    head.outside.filter((entry) => !changedCopies.has(entry.path)),
    head.record.filter((entry) => amendedSources.has(entry.path)),
    head.sameContent,
  )
  for (const [path, sources] of changedCopies) {
    copies.set(path, sources)
  }
  if (copies.size === 0) {
    return undefined
  }
  const stagedTree = (await gitOk(worktree, ["write-tree"])).trim()
  const staged = new Map(
    (await treeEntries(worktree, stagedTree, { recursive: true, sizes: true })).map((entry) => [
      entry.path,
      entry,
    ]),
  )
  const approvedModes = new Map(head.outside.map((entry) => [entry.path, entry.mode]))
  const stale = await mapBounded([...copies], RECORD_COPY_CONCURRENCY, async ([path, sources]) => {
    const copy = staged.get(path)
    const matches = await Promise.all(
      sources.map((source) => head.sameContent(copy, staged.get(source))),
    )
    if (matches.some(Boolean) && (copy === undefined || copy.mode === approvedModes.get(path))) {
      return
    }
    return `${path} (a copy of ${sources.join(", ")})`
  })
  const listed = stale.filter((entry) => entry !== undefined)
  if (listed.length === 0) {
    return undefined
  }
  return `the amendment left tracked copies of plan-record files out of step with their sources: ${listed.join("; ")}; every copy must keep its mode and match an amended source byte for byte (or as the same JSON value for .json files), so the amendment was discarded uncommitted`
}

/**
 * Stage the architect's plan-record change with its record copies and report
 * whether the plan record itself changed.
 */
async function stagePlanAmendment(
  worktree: string,
  planRelPath: string,
  copies: string[],
): Promise<boolean> {
  await gitOk(worktree, [LITERAL_PATHSPECS, "add", "-A", "--", planRelPath, ...copies])
  return await hasStagedChanges(worktree, planRelPath)
}

/** Restore tracked record copies, in the index and the working tree, to the approved revision. */
async function restoreRecordCopies(worktree: string, copies: string[]): Promise<void> {
  if (copies.length === 0) {
    return
  }
  await gitOk(worktree, [LITERAL_PATHSPECS, "checkout", "--no-overlay", "HEAD", "--", ...copies])
}

/**
 * Why a staged amendment is silent, or nothing when it records itself: the
 * authorization record must be part of the staged change and stay non-blank,
 * so no plan requirement changes without its recorded basis.
 */
async function unrecordedAmendment(
  worktree: string,
  planRelPath: string,
): Promise<string | undefined> {
  const authorization = planAuthorizationRelPath(planRelPath)
  if (!(await hasStagedChanges(worktree, authorization))) {
    return `the architect changed the plan record without recording the amendment in ${authorization}, so the amendment was discarded uncommitted`
  }
  const recorded = await git(worktree, ["show", `:${authorization}`])
  if (recorded.code === 0 && recorded.stdout.trim() !== "") {
    return undefined
  }
  return `the architect left the authorization record ${authorization} blank or removed, so the amendment was discarded uncommitted`
}

/** Commit the staged, validated plan-record amendment and its record copies. */
async function commitPlanAmendment(
  worktree: string,
  paths: string[],
  message: string,
): Promise<void> {
  await gitOk(worktree, [
    ...WITHOUT_HOOKS,
    LITERAL_PATHSPECS,
    "commit",
    "--only",
    "-m",
    message,
    "--",
    ...paths,
  ])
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
export {
  amendPlanForTask,
  findingTouchesPlanRecord,
  MAX_TOOLCHAIN_AMENDMENTS,
  protectedFindingsTitle,
  protectedRecordBlock,
  refundToolchainAmendment,
}

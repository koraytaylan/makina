import { join } from "node:path"
import { saveCheckpoint } from "./checkpoint.ts"
import { compareCodeUnits } from "./compare.ts"
import { errorMessage } from "./errorMessage.ts"
import {
  type FactoryDeps,
  finishTrackedSession,
  type IntegrationRound,
  isRecoverableRoleSession,
  MAX_SCOPE_SESSION_RESTARTS,
  resolvedRoleModel,
  roleSessionLossLabel,
  roleTurnOptions,
  spawnTrackedSession,
} from "./factoryContext.ts"
import { git, gitOk, revParse, shortOid } from "./git.ts"
import { assertIntegrationPacket } from "./integrationReview.ts"
import { loadPlan } from "./plan.ts"
import { integrationChecks } from "./planChecks.ts"
import { approvedPlanRef, restorePlanRecord } from "./planRecord.ts"
import { planAmendmentPacket } from "./prompts.ts"
import { REPEAT, repeatSequentially } from "./sequential.ts"
import { promptAndExtract, roleMilestone } from "./sessions.ts"
import { MAX_ROLE_SUMMARY_CHARACTERS } from "./taskOrchestrator.ts"
import {
  type Checkpoint,
  type Finding,
  type IntegrationProgress,
  type Plan,
  SEVERITIES,
  type Severity,
} from "./types.ts"
import { findingPath } from "./verdict.ts"
import { architectVerificationRules } from "./verification.ts"

/**
 * One owner-authorized amendment escalation per run. That escalation carries
 * every protected-record finding of the review that triggered it, so a later
 * review's protected-record finding fails closed instead of escalating again.
 */
const MAX_PLAN_AMENDMENT_ATTEMPTS = 1

/** Severity assumed for a protected finding whose reviewer omitted one, as the verdict contract does. */
const DEFAULT_FINDING_SEVERITY: Severity = "major"

/** Trailing separators on a checkout path, so a finding inside it is relativized exactly once. */
const TRAILING_SEPARATOR_PATTERN = /\/+$/u

/** The plan owner's read-only authorization record, relative to the plan directory. */
const AUTHORIZATION_RECORD = "AUTHORIZATION.md"

/**
 * Escalate every protected-record finding of one review, together, once to an
 * owner-authorized plan amendment architect.
 */
export async function protectedRecordBlock(options: {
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
  if (protectedFindings.length === 0) return undefined
  const finding = combinedProtectedFinding(protectedFindings)
  if ((progress.amendmentAttempts ?? 0) >= MAX_PLAN_AMENDMENT_ATTEMPTS) {
    return blockedPlanAmendment(
      deps,
      round,
      finding,
      "the run already spent its one owner-authorized amendment escalation",
    )
  }
  const approved = approvedPlanRef(checkpoint)
  if (!(await approvedAuthorizationExists(integrationWorktree, deps.plan, approved))) {
    // Absent authorization fails closed without spending an architect session.
    return blockedPlanAmendment(
      deps,
      round,
      finding,
      `the approved plan revision ${shortOid(approved)} has no owner authorization record at ${planAuthorizationRelPath(deps.plan)}`,
    )
  }
  await recordAmendmentEscalation({ deps, checkpoint, round, progress }, finding)
  const amended = await amendApprovedPlan({
    deps,
    checkpoint,
    integrationWorktree,
    round,
    finding,
  })
  if (amended.rejected) return blockedPlanAmendment(deps, round, finding, amended.rejected)
  if (amended.plan) {
    return {
      kind: "amend",
      detail: `round ${round}: architect recorded an owner-authorized plan-record amendment for "${finding.title}"; fresh gates and independent review follow`,
      plan: amended.plan,
    }
  }
  return blockedPlanAmendment(
    deps,
    round,
    finding,
    `the architect made no authorized plan-record change${amended.report.trim() ? `: ${amended.report.slice(0, MAX_ROLE_SUMMARY_CHARACTERS)}` : ""}`,
  )
}

/**
 * Spend the run's amendment escalation and announce it; the in-flight action
 * is persisted first so a thrown amendment failure still names it.
 */
async function recordAmendmentEscalation(
  options: {
    deps: FactoryDeps
    checkpoint: Checkpoint
    round: number
    progress: IntegrationProgress
  },
  finding: Finding,
): Promise<void> {
  const { deps, checkpoint, round, progress } = options
  const escalation = `round ${round}: review requires a protected plan-record change (${finding.title}); escalating one owner-authorized amendment to the architect`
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

/** One protected finding as a numbered line naming its severity, title and file. */
function numberedFinding(finding: Finding, index: number, detail: string | undefined): string {
  const file = finding.file ? ` (${finding.file})` : ""
  return `${index + 1}. [${finding.severity ?? DEFAULT_FINDING_SEVERITY}] ${finding.title}${file}: ${detail ?? "not specified"}`
}

/**
 * Fold every protected-record finding of one review losslessly into the single
 * finding the amendment packet carries: a lone finding passes unchanged, while
 * several are numbered with each title, severity, file, note and requested fix
 * so one escalation covers them all. The architect applies only the numbered
 * changes the owner record explicitly authorizes and reports every other one.
 */
export function combinedProtectedFinding(findings: Finding[]): Finding {
  const [only] = findings
  if (only && findings.length === 1) return only
  const severity = SEVERITIES.find((level) =>
    findings.some((finding) => finding.severity === level),
  )
  const files = [...new Set(findings.flatMap((finding) => (finding.file ? [finding.file] : [])))]
  return {
    title: `${findings.length} protected plan-record findings: ${findings.map((finding) => finding.title).join("; ")}`,
    severity: severity ?? DEFAULT_FINDING_SEVERITY,
    ...(files.length > 0 ? { file: files.join(", ") } : {}),
    note: `\n${findings.map((finding, index) => numberedFinding(finding, index, finding.note)).join("\n")}`,
    fix: `apply each numbered change only where the owner authorization record explicitly authorizes it, and report every numbered change it does not cover:\n${findings.map((finding, index) => numberedFinding(finding, index, finding.fix)).join("\n")}`,
  }
}

/** Leave the plan untouched and require a stopped-run repair with the missing owner authorization. */
async function blockedPlanAmendment(
  deps: FactoryDeps,
  round: number,
  finding: Finding,
  reason: string,
): Promise<IntegrationRound> {
  const detail = `round ${round}: review requires a protected plan-record change (${finding.title}); ${reason}; authorized stopped-run repair is required instead of another integration fix`
  deps.log(detail)
  await roleMilestone(deps.api, deps.invokingSessionID, detail, {
    stage: "review",
    round,
    protectedRecord: true,
  })
  return { kind: "blocked", detail }
}

/** The plan owner's authorization record, relative to the repository root. */
function planAuthorizationRelPath(plan: Pick<Plan, "relPath">): string {
  return `${plan.relPath}/${AUTHORIZATION_RECORD}`
}

/** The plan owner's authorization record inside one checkout. */
export function planAuthorizationPath(worktree: string, plan: Pick<Plan, "relPath">): string {
  return join(worktree, plan.relPath, AUTHORIZATION_RECORD)
}

/**
 * Whether the approved plan revision already carries a non-blank owner
 * authorization record. Only the plan owner, through host-owned approval or
 * stopped-run repair, can establish it; an amendment architect never can.
 */
async function approvedAuthorizationExists(
  worktree: string,
  plan: Pick<Plan, "relPath">,
  approvedRef: string,
): Promise<boolean> {
  const record = await git(worktree, ["show", `${approvedRef}:${planAuthorizationRelPath(plan)}`])
  return record.code === 0 && record.stdout.trim() !== ""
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
 * plan-record change. The owner authorization record is read-only: any edit to
 * it discards the whole uncommitted amendment and leaves the approved revision
 * where it was.
 */
function amendApprovedPlan(options: {
  deps: FactoryDeps
  checkpoint: Checkpoint
  integrationWorktree: string
  round: number
  finding: Finding
}): Promise<PlanAmendmentResult> {
  const { deps, checkpoint, integrationWorktree, round, finding } = options
  const { api, plan, config, invokingSessionID, log } = deps
  const archModel = resolvedRoleModel(config, "architect")
  const packet = planAmendmentPacket({
    planRelPath: plan.relPath,
    round,
    finding,
    authorizationPath: planAuthorizationPath(integrationWorktree, plan),
  })
  assertIntegrationPacket(packet)
  // A vanished amendment architect is replaced with the same finding.
  return repeatSequentially(async (attempt) => {
    const head = await revParse(integrationWorktree, "HEAD")
    const sessionId = await spawnTrackedSession(deps, {
      parentID: invokingSessionID,
      title: `Architect: plan amendment — round ${round}`,
      directory: integrationWorktree,
      agent: "build",
      permissions: architectVerificationRules(),
      model: archModel,
      verification: integrationChecks(plan, config),
      unrestrictedVerification: true,
    })
    try {
      const report = await promptAndExtract(
        api,
        sessionId,
        packet,
        roleTurnOptions(deps, deps.signal),
      )
      return await settlePlanAmendment(
        { deps, checkpoint, integrationWorktree, round },
        head,
        report,
      )
    } catch (error) {
      if (!isRecoverableRoleSession(error) || attempt >= MAX_SCOPE_SESSION_RESTARTS) throw error
      log(
        `Factory ${plan.slug}: plan amendment architect session ${roleSessionLossLabel(error)} (${attempt + 1}/${MAX_SCOPE_SESSION_RESTARTS}); starting a fresh architect with the same finding`,
      )
      return REPEAT
    } finally {
      await finishTrackedSession(deps, invokingSessionID, sessionId)
    }
  })
}

/**
 * Judge an amendment architect's finished turn against the host boundaries:
 * HEAD must not move, edits must stay inside the plan record, the owner
 * authorization record must be untouched, and the amended record must load
 * with the same task ids and runnable set; only then does the host commit the
 * change, move the approved plan revision to it and return the amended plan
 * that later rounds must judge against.
 */
async function settlePlanAmendment(
  options: {
    deps: FactoryDeps
    checkpoint: Checkpoint
    integrationWorktree: string
    round: number
  },
  head: string,
  report: string,
): Promise<PlanAmendmentResult> {
  const { deps, checkpoint, integrationWorktree, round } = options
  const { plan } = deps
  if ((await revParse(integrationWorktree, "HEAD")) !== head) {
    throw new Error("Plan amendment architect moved HEAD; only the host commits amendments")
  }
  await assertOnlyPlanRecordChanges(integrationWorktree, plan.relPath)
  if (await authorizationRecordChanged(integrationWorktree, plan)) {
    await restorePlanRecord(integrationWorktree, plan.relPath)
    return {
      report,
      rejected: `the architect edited the read-only owner authorization record ${planAuthorizationRelPath(plan)}, so the amendment was discarded uncommitted`,
    }
  }
  if (!(await stagePlanAmendment(integrationWorktree, plan.relPath))) return { report }
  const amended = await loadAmendedPlan(integrationWorktree, plan)
  if ("rejected" in amended) {
    await restorePlanRecord(integrationWorktree, plan.relPath)
    return { report, rejected: amended.rejected }
  }
  await commitPlanAmendment(integrationWorktree, plan.relPath, round)
  checkpoint.planApproved = await revParse(integrationWorktree, "HEAD")
  await saveCheckpoint(deps.root, checkpoint)
  return { plan: amended.plan, report }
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
  if (
    amended.slug !== previous.slug ||
    taskIdKey(amended, false) !== taskIdKey(previous, false) ||
    taskIdKey(amended, true) !== taskIdKey(previous, true)
  ) {
    return {
      rejected:
        "the amendment changed the plan's task ids or its gated/runnable task set, which only a stopped-run repair may change, so it was discarded uncommitted",
    }
  }
  return { plan: amended }
}

/** Whether the checkout's owner authorization record differs from HEAD in any way, staged or not. */
async function authorizationRecordChanged(
  worktree: string,
  plan: Pick<Plan, "relPath">,
): Promise<boolean> {
  const status = await gitOk(worktree, [
    "status",
    "--porcelain",
    "-z",
    "--untracked-files=all",
    "--",
    planAuthorizationRelPath(plan),
  ])
  return status !== ""
}

/**
 * A plan amendment may not smuggle in implementation or evidence edits. Paths
 * are read NUL-delimited and untrimmed, so quoted or whitespace-bearing names
 * are judged literally rather than as Git's display form.
 */
async function assertOnlyPlanRecordChanges(worktree: string, planRelPath: string): Promise<void> {
  const [modified, untracked] = await Promise.all([
    // Without rename pairing, a staged move into the record also lists its deleted source.
    gitOk(worktree, ["diff", "--name-only", "--no-renames", "-z", "HEAD"]),
    gitOk(worktree, ["ls-files", "--others", "--exclude-standard", "-z"]),
  ])
  const outside = [...modified.split("\0"), ...untracked.split("\0")]
    .filter(Boolean)
    .filter((path) => path !== planRelPath && !path.startsWith(`${planRelPath}/`))
  if (outside.length > 0) {
    throw new Error(
      `Plan amendment architect changed paths outside the plan record: ${outside.join(", ")}`,
    )
  }
}

/** An order-independent key of a plan's task ids, or of its runnable (ungated) ids only. */
function taskIdKey(plan: Plan, runnableOnly: boolean): string {
  return plan.tasks
    .filter((task) => !(runnableOnly && task.gated))
    .map((task) => task.id)
    .toSorted(compareCodeUnits)
    .join("\0")
}

/** Stage the architect's plan-record change and report whether anything is staged. */
async function stagePlanAmendment(worktree: string, planRelPath: string): Promise<boolean> {
  await gitOk(worktree, ["add", "-A", "--", planRelPath])
  const staged = await gitOk(worktree, ["diff", "--cached", "--name-only", "--", planRelPath])
  return staged.trim() !== ""
}

/** Commit the staged, validated plan-record amendment. */
async function commitPlanAmendment(
  worktree: string,
  planRelPath: string,
  round: number,
): Promise<void> {
  await gitOk(worktree, [
    "commit",
    "--only",
    "-m",
    `docs(plan): record owner-authorized amendment for round ${round}`,
    "--",
    planRelPath,
  ])
}

/**
 * A finding whose file lies in the protected plan record cannot be fixed by an
 * integration role. Only the finding's file is judged, with the same locator
 * stripping and normalization that groups fix batches, and with a path-segment
 * boundary: a note that merely cites a plan criterion, or a sibling plan whose
 * directory shares the prefix, is an ordinary finding for the fix pass, where
 * plan-record edits are still restored and a non-converging pass fails closed.
 * An absolute path inside the integration checkout is judged relative to it.
 */
export function findingTouchesPlanRecord(
  finding: Finding,
  planRelPath: string,
  integrationWorktree?: string,
): boolean {
  const path = findingPath(finding)
  const checkout = integrationWorktree?.replace(TRAILING_SEPARATOR_PATTERN, "")
  const relative =
    checkout && path.startsWith(`${checkout}/`) ? path.slice(checkout.length + 1) : path
  return relative === planRelPath || relative.startsWith(`${planRelPath}/`)
}

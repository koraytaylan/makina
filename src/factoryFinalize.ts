import { join } from "node:path"
import { ensureGitignore, saveCheckpoint } from "./checkpoint.ts"
import { errorMessage } from "./errorMessage.ts"
import { removeBuildDirectory } from "./execution.ts"
import {
  assertOwnedBranchCheckout,
  type FactoryDeps,
  type FactoryExecutionState,
  type IntegrationAcceptance,
  persistStop,
  publishActivity,
  runStopRequested,
} from "./factoryContext.ts"
import { integrationReview } from "./factoryIntegration.ts"
import { pathPresent } from "./fsPath.ts"
import {
  branchHead,
  type CleanupStep,
  commitAll,
  currentBranch,
  git,
  gitOk,
  LOCAL_FACTORY_SETTINGS,
  MAKINA_DIR,
  revParse,
  runCleanupSteps,
  serializedWorktree,
  shortOid,
  statusClean,
} from "./git.ts"
import { integrationChecks } from "./planChecks.ts"
import {
  PLAN_ROLLUP_RECORD,
  PLAN_SCOPE_DOCUMENT,
  PLAN_STATUS_DOCUMENT,
  planStatusPath,
} from "./planPaths.ts"
import { approvedPlanRef, planRecordIntegrityIssues, restorePlanRecord } from "./planRecord.ts"
import { roleMilestone } from "./sessions.ts"
import { ROLLUP_COMPLETE, recordPlanRun, recordRollupRow, writeStatusMarker } from "./status.ts"
import type { Checkpoint, FactoryConfig, Finding, Plan, Task } from "./types.ts"

const WHITESPACE_RUN_PATTERN = /\s+/gu

/**
 * The manual resume advice every stopped-run report ends with. The plugin
 * strips this exact text when it schedules an automatic resume, so reports and
 * that notice must share this one wording.
 */
export function manualResumeAdvice(slug: string): string {
  return `resume with /makina-implement ${slug}`
}

/** Stop tracking local factory settings while preserving the user's working copy. */
async function untrackFactorySettings(root: string): Promise<boolean> {
  const tracked = await git(root, ["ls-files", "--error-unmatch", "--", LOCAL_FACTORY_SETTINGS])
  if (tracked.code !== 0) return false
  await gitOk(root, ["rm", "--cached", "-f", "--", LOCAL_FACTORY_SETTINGS])
  return true
}

/**
 * Ignore local settings and untrack a committed copy without moving the base of
 * an existing run; callers use it only before a run creates its branch or after
 * landing, so a saved checkpoint never becomes stale.
 */
export async function migrateLocalSettings(root: string): Promise<void> {
  const ignoreChanged = await ensureGitignore(root)
  const untracked = await untrackFactorySettings(root)
  if (!(ignoreChanged || untracked)) return
  await gitOk(root, ["add", "--", ".gitignore"])
  if (await pathPresent(join(root, MAKINA_DIR, ".gitignore"))) {
    await gitOk(root, ["add", "--", `${MAKINA_DIR}/.gitignore`])
  }
  await gitOk(root, ["commit", "-m", "chore: ignore makina factory settings"])
}

/**
 * Suffix naming the last recorded integration action, or nothing when
 * integration never acted or the reported `detail` already names that action,
 * so a failure that is its own last action is never repeated in full.
 */
export function lastIntegrationAction(checkpoint: Checkpoint, detail = ""): string {
  const last = checkpoint.integration?.lastDetail
  return last && !detail.includes(last) ? `; last action: ${last}` : ""
}

/** Settle a finished worker pool: report a stop or task failure, otherwise integrate and land. */
export async function finalizeFactoryRun(
  deps: FactoryDeps,
  state: FactoryExecutionState,
): Promise<string> {
  const taskResult = await taskPoolResult(deps, state)
  if (taskResult !== undefined) {
    return taskResult
  }
  return integrateAndLand(deps, state)
}

/** Resolve stop or failure before integration; no unfinished task may be treated as completed. */
async function taskPoolResult(
  deps: FactoryDeps,
  state: FactoryExecutionState,
): Promise<string | undefined> {
  const { root, plan, log } = deps
  const { checkpoint, planBranch, runnable, statuses, failed } = state
  if (await runStopRequested(deps)) {
    const cause = await persistStop(deps, checkpoint)
    const landed = runnable.filter((task) => statuses.get(task.id) === "done").length
    log(
      `Factory ${plan.slug}: stopped before integration (${landed}/${runnable.length} landed); in-flight role work was interrupted; reason: ${cause}`,
    )
    return `stopped safely: ${landed}/${runnable.length} task(s) landed; reason: ${cause}; in-flight role work was interrupted and only landed tasks are kept on the plan branch ${planBranch}, which is preserved — ${manualResumeAdvice(plan.slug)}`
  }
  const unfinished = runnable.filter((task) => statuses.get(task.id) !== "done")
  if (failed.length === 0 && unfinished.length === 0) {
    return undefined
  }
  checkpoint.phase = "failed"
  if (failed.length === 0) {
    // The checkpoint, dashboard and chat report name the same cause.
    const cause = `unfinished task(s) ${unfinished.map((task) => task.id).join(", ")} have no runnable dependencies`
    checkpoint.failureReason = cause
    await saveCheckpoint(root, checkpoint)
    return `failed: ${cause} — refusing to complete ${plan.slug}`
  }
  const blocked = runnable
    .filter((task) => statuses.get(task.id) !== "done" && !failed.includes(task.id))
    .map((task) => task.id)
  const reasons = failed.flatMap((id) => {
    const reason = checkpoint.tasks[id]?.failureReason
    return reason ? [`${id}: ${reason}`] : []
  })
  // The checkpoint, dashboard and chat report name the same one-line cause; only the
  // chat report adds the rerun advice.
  const cause = `task(s) ${failed.join(", ")} did not complete${blocked.length > 0 ? `; task(s) ${blocked.join(", ")} were blocked by them` : ""}${reasons.length > 0 ? `; ${reasons.join("; ")}` : ""}`
  checkpoint.failureReason = cause
  await saveCheckpoint(root, checkpoint)
  return `failed: ${cause} — the plan branch ${planBranch} keeps every landed task; resolve the blocker before rerunning /makina-implement to retry the failed ones`
}

/**
 * Require integration acceptance and plan-record integrity before recording
 * and landing completion. Completion records and the landing use the plan the
 * acceptance was judged against, including an owner-authorized amendment.
 */
async function integrateAndLand(
  runDeps: FactoryDeps,
  state: FactoryExecutionState,
): Promise<string> {
  const { root, config, log } = runDeps
  const { checkpoint, planBranch, integrationWorktree } = state
  const stopBeforeReview = await stopBeforeIntegration(runDeps, checkpoint, planBranch)
  if (stopBeforeReview) {
    return stopBeforeReview
  }
  const integration = await integrationReview(runDeps, checkpoint, integrationWorktree)
  const stopAfterReview = await stopAfterIntegration(runDeps, checkpoint, planBranch)
  if (stopAfterReview) {
    return stopAfterReview
  }
  if (!integration.ok) {
    const detail = `${integration.detail}${lastIntegrationAction(checkpoint, integration.detail)}`
    checkpoint.phase = "failed"
    checkpoint.failureReason = detail
    await saveCheckpoint(root, checkpoint)
    return `failed: integration review did not close (${detail}) — the plan branch ${planBranch} is not landed; every task stays landed; resolve the reported blocker before rerunning /makina-implement to retry only this stage`
  }
  const deps = { ...runDeps, plan: integration.plan }
  const { plan } = deps
  log(
    `Factory ${plan.slug}: integration review accepted; landing the plan on ${config.baseBranch}.`,
  )
  const recordIssue = await planRecordIssue(plan, checkpoint, integrationWorktree)
  if (recordIssue) {
    checkpoint.phase = "failed"
    checkpoint.failureReason = recordIssue
    await saveCheckpoint(root, checkpoint)
    return `failed: ${recordIssue}`
  }
  await assertLandingBase(deps, checkpoint)
  await assertAcceptedPlanHead(deps, state, integration.head, "record completion")
  const completed = await recordPlanCompletion(deps, state, integration)
  return landCompletedPlan(deps, state, { ...integration, head: completed })
}

/**
 * Require the plan branch tip and the integration checkout's HEAD to be
 * exactly `expected` (the accepted review head, or the host's completion
 * commit on it), with the checkout still on the plan branch. Integration
 * roles hold shell authority, so a branch switch or rewrite would otherwise
 * land a tree the accepting review never judged.
 * @throws {Error} Naming the actual tip and the refused `action`; the plan
 *   branch is preserved and nothing is landed.
 */
async function assertAcceptedPlanHead(
  deps: FactoryDeps,
  state: FactoryExecutionState,
  expected: string,
  action: string,
): Promise<void> {
  const { planBranch, integrationWorktree } = state
  const head = await assertOwnedBranchCheckout({
    worktree: integrationWorktree,
    branch: planBranch,
    subject: "integration checkout",
    action,
  })
  const tip = await branchHead(deps.root, planBranch)
  if (head !== expected || tip !== expected) {
    throw new Error(
      `refused: plan branch ${planBranch} is at ${shortOid(tip)} (integration checkout HEAD ${shortOid(head)}), not the accepted ${shortOid(expected)}; refusing to ${action}; the plan branch is preserved and nothing was landed`,
    )
  }
}

async function stopBeforeIntegration(
  deps: FactoryDeps,
  checkpoint: Checkpoint,
  planBranch: string,
): Promise<string | undefined> {
  const { root, plan } = deps
  if (!(await runStopRequested(deps))) {
    checkpoint.phase = "integrating"
    await saveCheckpoint(root, checkpoint)
    await roleMilestone(
      deps.api,
      deps.invokingSessionID,
      `Plan ${plan.slug}: all runnable tasks are landed; starting host-owned integration (approved gates, then independent review).`,
      { stage: "integrating" },
    )
    deps.log(
      `Factory ${plan.slug}: all runnable tasks landed; starting integration gates and review.`,
    )
    return undefined
  }
  const cause = await persistStop(deps, checkpoint)
  return `stopped safely before integration review; reason: ${cause}; the plan is not landed and every task stays landed — the plan branch ${planBranch} is preserved; ${manualResumeAdvice(plan.slug)}`
}

async function stopAfterIntegration(
  deps: FactoryDeps,
  checkpoint: Checkpoint,
  planBranch: string,
): Promise<string | undefined> {
  const { plan } = deps
  if (!(await runStopRequested(deps))) {
    return undefined
  }
  const cause = await persistStop(deps, checkpoint)
  const attempted = `${checkpoint.integration?.rounds ?? 0} round(s) attempted`
  return `stopped safely after integration review (${attempted}${lastIntegrationAction(checkpoint)}); reason: ${cause}; the plan is not landed and every task stays landed — the plan branch ${planBranch} is preserved; ${manualResumeAdvice(plan.slug)}`
}

/** Describe plan-record drift since approval as a bare cause; callers add the failure prefix. */
async function planRecordIssue(
  plan: Plan,
  checkpoint: Checkpoint,
  integrationWorktree: string,
): Promise<string | undefined> {
  const issues = await planRecordIntegrityIssues(
    integrationWorktree,
    plan.relPath,
    approvedPlanRef(checkpoint),
    "HEAD",
  )
  return issues.length === 0
    ? undefined
    : `the plan record ${plan.relPath} changed during the run — ${issues.join("; ")} — refusing to land ${plan.slug}; the plan branch ${checkpoint.planBranch} is preserved`
}

/**
 * Commit host-owned completion records on the plan branch before the
 * base-branch landing.
 * @returns The completion commit, the exact plan-branch tip landing must merge.
 */
async function recordPlanCompletion(
  deps: FactoryDeps,
  state: FactoryExecutionState,
  integration: IntegrationAcceptance,
): Promise<string> {
  const { plan, log } = deps
  const { integrationWorktree, runnable, skipped } = state
  const followUps = followUpEntries(integration.followUps)
  await restorePlanRecord(integrationWorktree, plan.relPath)
  await recordPlanRun(
    join(integrationWorktree, plan.relPath),
    `completed ${runnable.length}/${runnable.length}${skipped.length > 0 ? `, ${skipped.length} gated skipped` : ""}; integration rounds ${integration.rounds}${followUps.length > 0 ? `; follow-ups (${followUps.length} minor integration finding(s)): ${followUps.join("; ")}` : ""}`,
  )
  await writeStatusMarker(planStatusPath(join(integrationWorktree, plan.relPath)), "completed")
  await writeStatusMarker(join(integrationWorktree, plan.relPath, PLAN_SCOPE_DOCUMENT), "completed")
  await recordRollupRow(
    integrationWorktree,
    plan.slug,
    ROLLUP_COMPLETE,
    `${runnable.length}/${runnable.length}`,
  )
  log(`updated the ${PLAN_ROLLUP_RECORD} roll-up row on the plan branch`)
  return commitAll(integrationWorktree, `chore: record completion of ${plan.slug}`)
}

/** What every landing-base refusal keeps, so the user knows nothing was discarded or landed. */
const LANDING_BASE_PRESERVED = "preserving user work and the unlanded plan branch"

/**
 * A long implementation must never discard user edits or land against a
 * different base checkout. Each condition is checked in turn and refused with
 * its own cause, so the user knows whether to switch back, commit or stash
 * edits, or start stopped-run recovery for a moved base.
 * @throws {Error} When the base checkout is on another branch or a detached
 * HEAD, has moved from the run's base, or has uncommitted changes.
 */
async function assertLandingBase(deps: FactoryDeps, checkpoint: Checkpoint): Promise<void> {
  const { root, config } = deps
  const branch = await currentBranch(root)
  if (branch !== config.baseBranch) {
    throw new Error(
      `refused: base checkout ${root} is on ${branch ? `branch ${branch}` : "a detached HEAD"}, not ${config.baseBranch}; ${LANDING_BASE_PRESERVED}`,
    )
  }
  const head = await revParse(root, "HEAD")
  if (head !== checkpoint.base) {
    throw new Error(
      `refused: ${config.baseBranch} moved from the run's base ${shortOid(checkpoint.base)} to ${shortOid(head)} during implementation; ${LANDING_BASE_PRESERVED}`,
    )
  }
  if (!(await statusClean(root))) {
    throw new Error(
      `refused: base checkout ${root} has uncommitted changes; ${LANDING_BASE_PRESERVED}`,
    )
  }
}

/**
 * Land exactly the verified completion commit (`integration.head`), persist
 * the landed phase, then remove its integration checkout and branch as logged
 * best-effort cleanup. Nothing after the landed checkpoint may throw: the base
 * already holds the landing, so a later failure is logged, never reported as
 * a failed or stopped run.
 */
async function landCompletedPlan(
  deps: FactoryDeps,
  state: FactoryExecutionState,
  integration: IntegrationAcceptance,
): Promise<string> {
  const { root, plan, config } = deps
  const { checkpoint, planBranch, integrationWorktree, runnable, skipped, statuses } = state
  const landingStarted = Date.now()
  await publishActivity(deps, {
    stage: "landing",
    label: "landing plan",
    completed: 0,
    total: 1,
    startedAt: landingStarted,
  })
  const taskLines = plan.tasks
    .filter((task) => !task.gated && statuses.get(task.id) === "done")
    .map((task) => formatLandedTask(task, checkpoint))
    .join("\n")
  await assertLandingBase(deps, checkpoint)
  await assertAcceptedPlanHead(deps, state, integration.head, "land the plan")
  await mergePlan({
    root,
    strategy: config.landStrategy,
    gates: integrationChecks(plan, config),
    planBranch,
    plan,
    runnable,
    skipped,
    integration,
    taskLines,
  })
  const landed = await revParse(root, "HEAD")
  // The base already holds the landing, so the landed phase is persisted
  // before any cleanup: a crash during cleanup can never leave a non-landed
  // checkpoint on a moved base.
  checkpoint.phase = "landed"
  await saveCheckpoint(root, checkpoint)
  await cleanUpLandedPlan(deps, planBranch, integrationWorktree)
  try {
    await publishActivity(deps, {
      stage: "landing",
      label: "landing plan",
      completed: 1,
      total: 1,
      startedAt: landingStarted,
    })
  } catch (error) {
    deps.log(`Factory ${plan.slug}: landed activity update failed: ${errorMessage(error)}`)
  }
  try {
    await migrateLocalSettings(root)
  } catch (error) {
    deps.log(`Factory ${plan.slug}: local settings migration failed: ${errorMessage(error)}`)
  }
  return `completed: plan ${plan.slug} — ${runnable.length}/${runnable.length} task(s) landed${skipped.length > 0 ? `, ${skipped.length} gated task(s) skipped` : ""}, integration review closed after ${integration.rounds} round(s), landed on ${config.baseBranch} as ${shortOid(landed)} (${config.landStrategy})${followUpReport(integration.followUps, plan)}`
}

/**
 * Remove a landed plan's integration checkout, branch, stale worktree
 * metadata and build output. Each step is attempted on its own and every
 * failure is logged, never thrown: the landing and its checkpoint are already
 * durable, so cleanup can only leave named leftovers, not fail the landing.
 */
async function cleanUpLandedPlan(
  deps: FactoryDeps,
  planBranch: string,
  integrationWorktree: string,
): Promise<void> {
  const { root, plan } = deps
  const steps: CleanupStep[] = [
    [
      "integration checkout removal",
      () =>
        serializedWorktree(() =>
          gitOk(root, ["worktree", "remove", "--force", integrationWorktree]),
        ),
    ],
    ["plan branch deletion", () => gitOk(root, ["branch", "-D", planBranch])],
    ["worktree prune", () => serializedWorktree(() => gitOk(root, ["worktree", "prune"]))],
    ["integration build output cleanup", () => removeBuildDirectory(integrationWorktree)],
  ]
  // Branch deletion and worktree metadata pruning must follow the removal in order.
  await runCleanupSteps(steps, (label, error) =>
    deps.log(`Factory ${plan.slug}: ${label} failed: ${errorMessage(error)}`),
  )
}

/** One single-line `[severity] title (file)` entry per accepted minor finding, in review order. */
function followUpEntries(findings: readonly Finding[]): string[] {
  return findings.map(
    (finding) =>
      `[${finding.severity ?? "minor"}] ${singleLine(finding.title)}${finding.file ? ` (${singleLine(finding.file)})` : ""}`,
  )
}

/** Collapse reviewer-supplied text to one line so it cannot break a record or commit layout. */
function singleLine(text: string): string {
  return text.replace(WHITESPACE_RUN_PATTERN, " ").trim()
}

/** The completion report's follow-up suffix, naming where the host recorded them. */
function followUpReport(findings: readonly Finding[], plan: Plan): string {
  const entries = followUpEntries(findings)
  if (entries.length === 0) return ""
  return `; ${entries.length} minor follow-up(s) recorded in ${plan.relPath}/${PLAN_STATUS_DOCUMENT} and the landing commit: ${entries.join("; ")}`
}

/** A landing commit body section listing accepted minor findings, or nothing when there are none. */
function followUpSection(findings: readonly Finding[]): string {
  const entries = followUpEntries(findings)
  if (entries.length === 0) return ""
  return `Follow-ups (minor integration findings accepted at review):\n${entries.map((entry) => `- ${entry}`).join("\n")}\n`
}

function formatLandedTask(task: Task, checkpoint: Checkpoint): string {
  const landingOid = checkpoint.tasks[task.id]?.landingOid
  return `- ${task.id}: ${task.title}${landingOid ? ` (merged as ${landingOid})` : ""}`
}

async function mergePlan(options: {
  root: string
  strategy: FactoryConfig["landStrategy"]
  gates: FactoryConfig["gates"]
  planBranch: string
  plan: Plan
  runnable: Task[]
  skipped: string[]
  integration: IntegrationAcceptance
  taskLines: string
}): Promise<void> {
  const { root, strategy, gates, planBranch, plan, runnable, skipped, integration, taskLines } =
    options
  const followUps = followUpSection(integration.followUps)
  // The verified commit is merged, never the branch name, so the landing is exactly what was checked.
  const { head } = integration
  if (strategy === "merge") {
    await gitOk(root, [
      "merge",
      "--no-ff",
      head,
      "-m",
      `chore: merge plan ${plan.slug}`,
      ...(followUps ? ["-m", followUps.trimEnd()] : []),
    ])
    return
  }
  await gitOk(root, ["merge", "--squash", head])
  await commitSquashedPlan(
    root,
    { planBranch, head },
    `chore: land plan ${plan.slug}\n\nPlan ${plan.relPath} executed by the makina factory: ${runnable.length} task(s) landed, integration review closed after ${integration.rounds} round(s)${skipped.length > 0 ? `, ${skipped.length} gated task(s) skipped` : ""}.\n\nTasks:\n${taskLines}\n\nGates:\n${gates.map((gate) => `- ${gate.name}: ${gate.command}`).join("\n")}\n${followUps ? `\n${followUps}` : ""}`,
  )
}

/** NUL-separated path list from a `git diff --name-only -z` invocation. */
async function diffPaths(root: string, args: string[]): Promise<string[]> {
  const out = await gitOk(root, ["diff", "--name-only", "--no-renames", "-z", ...args])
  return out.split("\0").filter((path) => path !== "")
}

/**
 * Commit exactly the squash-staged changes of the verified plan `head` in the
 * base checkout. Unlike `git add -A`, this never sweeps untracked or modified
 * local files into the landing; a force-staged local settings file the plan
 * did not change is unstaged while its working copy is kept, and any other
 * index drift fails closed before a commit is written.
 * @throws {Error} When the staged paths differ from the plan branch's changes.
 */
async function commitSquashedPlan(
  root: string,
  landing: { planBranch: string; head: string },
  message: string,
): Promise<void> {
  const { planBranch, head } = landing
  const planPaths = new Set(await diffPaths(root, ["HEAD", head]))
  let staged = await diffPaths(root, ["--cached"])
  if (staged.includes(LOCAL_FACTORY_SETTINGS) && !planPaths.has(LOCAL_FACTORY_SETTINGS)) {
    await gitOk(root, ["restore", "--staged", "--", LOCAL_FACTORY_SETTINGS])
    staged = await diffPaths(root, ["--cached"])
  }
  const stagedPaths = new Set(staged)
  const unexpected = staged.filter((path) => !planPaths.has(path))
  const missing = [...planPaths].filter((path) => !stagedPaths.has(path))
  if (unexpected.length > 0 || missing.length > 0) {
    throw new Error(
      `refusing to land ${planBranch}: the squash index does not match the plan branch${unexpected.length > 0 ? `; unexpected staged path(s): ${unexpected.join(", ")}` : ""}${missing.length > 0 ? `; missing plan path(s): ${missing.join(", ")}` : ""} — the base checkout keeps the uncommitted squash for inspection and the plan branch is preserved`,
    )
  }
  await gitOk(root, ["commit", "-m", message])
}

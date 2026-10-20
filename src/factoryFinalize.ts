import { join } from "node:path"
import { ensureGitignore, saveCheckpoint } from "./checkpoint.ts"
import { errorMessage } from "./errorMessage.ts"
import { removeBuildDirectory } from "./execution.ts"
import {
  type FactoryDeps,
  type FactoryExecutionState,
  type IntegrationAcceptance,
  publishActivity,
  runStopRequested,
  stopCause,
} from "./factoryContext.ts"
import { integrationReview } from "./factoryIntegration.ts"
import { pathPresent } from "./fsPath.ts"
import {
  commitAll,
  currentBranch,
  git,
  gitOk,
  LOCAL_FACTORY_SETTINGS,
  MAKINA_DIR,
  revParse,
  serializedWorktree,
  shortOid,
  statusClean,
} from "./git.ts"
import { integrationChecks } from "./planChecks.ts"
import { approvedPlanRef, planRecordIntegrityIssues, restorePlanRecord } from "./planRecord.ts"
import { forEachSequentially } from "./sequential.ts"
import { roleMilestone } from "./sessions.ts"
import { ROLLUP_COMPLETE, recordPlanRun, recordRollupRow, writeStatusMarker } from "./status.ts"
import type { Checkpoint, FactoryConfig, Finding, Plan, Task } from "./types.ts"

const WHITESPACE_RUN_PATTERN = /\s+/gu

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

/** Suffix naming the last recorded integration action, or nothing when integration never acted. */
export function lastIntegrationAction(checkpoint: Checkpoint): string {
  const last = checkpoint.integration?.lastDetail
  return last ? `; last action: ${last}` : ""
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
    const cause = stopCause(deps)
    checkpoint.phase = "stopped"
    checkpoint.stopReason = cause
    await saveCheckpoint(root, checkpoint)
    const landed = runnable.filter((task) => statuses.get(task.id) === "done").length
    log(
      `factory ${plan.slug}: stopped before integration (${landed}/${runnable.length} landed); in-flight role work was interrupted; reason: ${cause}`,
    )
    return `stopped safely: ${landed}/${runnable.length} task(s) landed; reason: ${cause}; in-flight role work was interrupted and only landed tasks are kept on the plan branch ${planBranch}, which is preserved — resume with /makina-implement ${plan.slug}`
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
  checkpoint.failureReason = `task(s) ${failed.join(", ")} did not complete`
  await saveCheckpoint(root, checkpoint)
  const blocked = runnable
    .filter((task) => statuses.get(task.id) !== "done" && !failed.includes(task.id))
    .map((task) => task.id)
  const reasons = failed.flatMap((id) => {
    const reason = checkpoint.tasks[id]?.failureReason
    return reason ? [`${id}: ${reason}`] : []
  })
  return `failed: task(s) ${failed.join(", ")} did not complete${blocked.length > 0 ? `; task(s) ${blocked.join(", ")} were blocked by them` : ""} — the plan branch ${planBranch} keeps every landed task; resolve the blocker before rerunning /makina-implement to retry the failed ones${reasons.length > 0 ? `\n${reasons.join("\n")}` : ""}`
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
    const detail = `${integration.detail}${lastIntegrationAction(checkpoint)}`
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
  await recordPlanCompletion(deps, state, integration)
  return landCompletedPlan(deps, state, integration)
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
    const gates = integrationChecks(plan, deps.config)
    await roleMilestone(
      deps.api,
      deps.invokingSessionID,
      `Plan ${plan.slug}: all runnable tasks are landed; running ${gates.length} approved integration gate${gates.length === 1 ? "" : "s"} before independent review. This is host work, so review subagents appear only after the gates finish.`,
      { stage: "integrating" },
    )
    deps.log(
      `Factory ${plan.slug}: all runnable tasks landed; starting integration gates and review.`,
    )
    return undefined
  }
  const cause = stopCause(deps)
  checkpoint.phase = "stopped"
  checkpoint.stopReason = cause
  await saveCheckpoint(root, checkpoint)
  return `stopped safely before integration review; reason: ${cause}; the plan is not landed and every task stays landed — the plan branch ${planBranch} is preserved; resume with /makina-implement ${plan.slug}`
}

async function stopAfterIntegration(
  deps: FactoryDeps,
  checkpoint: Checkpoint,
  planBranch: string,
): Promise<string | undefined> {
  const { root, plan } = deps
  if (!(await runStopRequested(deps))) {
    return undefined
  }
  const cause = stopCause(deps)
  checkpoint.phase = "stopped"
  checkpoint.stopReason = cause
  await saveCheckpoint(root, checkpoint)
  const attempted = `${checkpoint.integration?.rounds ?? 0} round(s) attempted`
  return `stopped safely after integration review (${attempted}${lastIntegrationAction(checkpoint)}); reason: ${cause}; the plan is not landed and every task stays landed — the plan branch ${planBranch} is preserved; resume with /makina-implement ${plan.slug}`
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

/** Commit host-owned completion records on the plan branch before the base-branch landing. */
async function recordPlanCompletion(
  deps: FactoryDeps,
  state: FactoryExecutionState,
  integration: IntegrationAcceptance,
): Promise<void> {
  const { plan, log } = deps
  const { integrationWorktree, runnable, skipped } = state
  const followUps = followUpEntries(integration.followUps)
  await restorePlanRecord(integrationWorktree, plan.relPath)
  await recordPlanRun(
    join(integrationWorktree, plan.relPath),
    `completed ${runnable.length}/${runnable.length}${skipped.length > 0 ? `, ${skipped.length} gated skipped` : ""}; integration rounds ${integration.rounds}${followUps.length > 0 ? `; follow-ups (${followUps.length} minor integration finding(s)): ${followUps.join("; ")}` : ""}`,
  )
  await writeStatusMarker(join(integrationWorktree, plan.relPath, "STATUS.md"), "completed")
  await writeStatusMarker(join(integrationWorktree, plan.relPath, "PLAN.md"), "completed")
  await recordRollupRow(
    integrationWorktree,
    plan.slug,
    ROLLUP_COMPLETE,
    `${runnable.length}/${runnable.length}`,
  )
  log("updated the docs/plans/STATUS.md roll-up row on the plan branch")
  await commitAll(integrationWorktree, `chore: record completion of ${plan.slug}`)
}

/** A long implementation must never discard user edits or land against a different base checkout. */
async function assertLandingBase(deps: FactoryDeps, checkpoint: Checkpoint): Promise<void> {
  if (
    (await currentBranch(deps.root)) !== deps.config.baseBranch ||
    (await revParse(deps.root, "HEAD")) !== checkpoint.base ||
    !(await statusClean(deps.root))
  ) {
    throw new Error(
      "Base checkout changed during implementation; preserving user work and the unlanded plan branch",
    )
  }
}

/**
 * Land the completed plan, persist the landed phase, then remove its
 * integration checkout and branch as logged best-effort cleanup.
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
  await publishActivity(deps, {
    stage: "landing",
    label: "landing plan",
    completed: 1,
    total: 1,
    startedAt: landingStarted,
  })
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
  const steps: Array<[string, () => Promise<unknown>]> = [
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
  await forEachSequentially(steps, async ([label, step]) => {
    try {
      await step()
    } catch (error) {
      deps.log(`Factory ${plan.slug}: ${label} failed: ${errorMessage(error)}`)
    }
  })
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
  return `; ${entries.length} minor follow-up(s) recorded in ${plan.relPath}/STATUS.md and the landing commit: ${entries.join("; ")}`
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
  if (strategy === "merge") {
    await gitOk(root, [
      "merge",
      "--no-ff",
      planBranch,
      "-m",
      `chore: merge plan ${plan.slug}`,
      ...(followUps ? ["-m", followUps.trimEnd()] : []),
    ])
    return
  }
  await gitOk(root, ["merge", "--squash", planBranch])
  await commitSquashedPlan(
    root,
    planBranch,
    `chore: land plan ${plan.slug}\n\nPlan ${plan.relPath} executed by the makina factory: ${runnable.length} task(s) landed, integration review closed after ${integration.rounds} round(s)${skipped.length > 0 ? `, ${skipped.length} gated task(s) skipped` : ""}.\n\nTasks:\n${taskLines}\n\nGates:\n${gates.map((gate) => `- ${gate.name}: ${gate.command}`).join("\n")}\n${followUps ? `\n${followUps}` : ""}`,
  )
}

/** NUL-separated path list from a `git diff --name-only -z` invocation. */
async function diffPaths(root: string, args: string[]): Promise<string[]> {
  const out = await gitOk(root, ["diff", "--name-only", "--no-renames", "-z", ...args])
  return out.split("\0").filter((path) => path !== "")
}

/**
 * Commit exactly the plan's squash-staged changes in the base checkout. Unlike
 * `git add -A`, this never sweeps untracked or modified local files into the
 * landing; a force-staged local settings file the plan did not change is
 * unstaged while its working copy is kept, and any other index drift fails
 * closed before a commit is written.
 * @throws {Error} When the staged paths differ from the plan branch's changes.
 */
async function commitSquashedPlan(
  root: string,
  planBranch: string,
  message: string,
): Promise<void> {
  const planPaths = new Set(await diffPaths(root, ["HEAD", planBranch]))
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

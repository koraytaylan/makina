import { join } from "node:path"
import { saveCheckpoint } from "./checkpoint.ts"
import { ensureGitignore } from "./checkpointIgnore.ts"
import { errorMessage } from "./errorMessage.ts"
import { removeBuildDirectory } from "./execution.ts"
import {
  assertOwnedBranchCheckout,
  branchLabel,
  type FactoryDeps,
  type FactoryExecutionState,
  type IntegrationAcceptance,
  persistFailure,
  persistStop,
  publishProgress,
  runStopRequested,
} from "./factoryContext.ts"
import { runIntegrationRounds } from "./factoryIntegration.ts"
import { pathPresent } from "./fsPath.ts"
import {
  branchHead,
  type CleanupStep,
  commitAll,
  currentBranch,
  diffNameOnly,
  git,
  gitOk,
  LOCAL_FACTORY_SETTINGS,
  MAKINA_DIR,
  revParse,
  runCleanupSteps,
  serializedWorktree,
  shortOid,
  statusClean,
  WITHOUT_HOOKS,
} from "./git.ts"
import { noop } from "./noop.ts"
import { implementInvocation } from "./permissions.ts"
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
import { landedCount } from "./taskPool.ts"
import {
  type Checkpoint,
  type FactoryConfig,
  type Finding,
  NON_BLOCKING_SEVERITY,
  type Plan,
  type Task,
  type ToolCalling,
} from "./types.ts"

const WHITESPACE_RUN_PATTERN = /\s+/gu
/** What a stop around integration review keeps: no landing, no task undone. */
const STOPPED_UNLANDED = "the plan is not landed and every task stays landed"

/**
 * The manual resume advice every stopped-run report ends with, worded for the
 * host's tool calling. The plugin strips this exact text when it schedules an
 * automatic resume on the same host, so reports and that notice share this one wording.
 */
function manualResumeAdvice(toolCalling: ToolCalling, slug: string): string {
  return `resume with ${implementInvocation(toolCalling, slug)}`
}

/** Separator between the parts of a stopped-run report, including its trailing resume advice. */
const STOPPED_REPORT_SEPARATOR = "; "

/** The facts one stopped-run report states around its shared skeleton. */
interface StoppedReportFacts {
  /** Text right after "stopped safely": a phase (" before integration review") or progress (": 1/2 task(s) landed"). */
  situation: string
  /** The actual stop cause the checkpoint records. */
  cause: string
  /** What the stop kept or left unlanded. */
  kept: string
  planBranch: string
}

/**
 * The single wording of every stopped-run report: situation, actual cause, what
 * was kept, the preserved plan branch and the {@link manualResumeAdvice}, each
 * joined by {@link STOPPED_REPORT_SEPARATOR} so the plugin strips the advice exactly.
 */
function stoppedReport(toolCalling: ToolCalling, slug: string, facts: StoppedReportFacts): string {
  return [
    `stopped safely${facts.situation}`,
    `reason: ${facts.cause}`,
    facts.kept,
    `the plan branch ${facts.planBranch} is preserved`,
    manualResumeAdvice(toolCalling, slug),
  ].join(STOPPED_REPORT_SEPARATOR)
}

/** Stop tracking local factory settings while preserving the user's working copy. */
async function untrackFactorySettings(root: string): Promise<boolean> {
  const tracked = await git(root, ["ls-files", "--error-unmatch", "--", LOCAL_FACTORY_SETTINGS])
  if (tracked.code !== 0) {
    return false
  }
  await gitOk(root, ["rm", "--cached", "-f", "--", LOCAL_FACTORY_SETTINGS])
  return true
}

/**
 * Ignore local settings and untrack a committed copy without moving the base of
 * an existing run; callers use it only before a run creates its branch or after
 * landing, so a saved checkpoint never becomes stale. A checkout with any user
 * change is left untouched, so neither a staged file nor an unstaged
 * `.gitignore` edit is swept into the migration commit; a later call retries.
 * @returns Whether the settings are migrated; `false` when deferred by a dirty checkout.
 * @throws {Error} When the index gained a path the migration did not stage.
 */
async function migrateLocalSettings(root: string): Promise<boolean> {
  if (!(await statusClean(root))) {
    return false
  }
  const ignoreChanged = await ensureGitignore(root)
  const untracked = await untrackFactorySettings(root)
  if (!(ignoreChanged || untracked)) {
    return true
  }
  const owned = new Set([".gitignore", `${MAKINA_DIR}/.gitignore`, LOCAL_FACTORY_SETTINGS])
  await gitOk(root, ["add", "--", ".gitignore"])
  if (await pathPresent(join(root, MAKINA_DIR, ".gitignore"))) {
    await gitOk(root, ["add", "--", `${MAKINA_DIR}/.gitignore`])
  }
  const unexpected = (await diffPaths(root, ["--cached"])).filter((path) => !owned.has(path))
  if (unexpected.length > 0) {
    throw new Error(
      `refusing to commit the local settings migration: unexpected staged path(s): ${unexpected.join(", ")}`,
    )
  }
  await gitOk(root, ["commit", "-m", "chore: ignore makina factory settings"])
  return true
}

/**
 * Suffix naming the last recorded integration action, or nothing when
 * integration never acted or the reported `detail` already names that action,
 * so a failure that is its own last action is never repeated in full.
 */
function lastIntegrationAction(checkpoint: Checkpoint, detail = ""): string {
  const last = checkpoint.integration?.lastDetail
  if (last && !detail.includes(last)) {
    return `; last action: ${last}`
  }
  return ""
}

/** Settle a finished worker pool: report a stop or task failure, otherwise integrate and land. */
async function finalizeFactoryRun(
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
  const { plan, log } = deps
  const { checkpoint, planBranch, runnable, statuses, failed } = state
  if (await runStopRequested(deps)) {
    const cause = await persistStop(deps, checkpoint)
    const landed = landedCount(runnable, (task) => statuses.get(task.id) === "done")
    log(
      `stopped before integration (${landed}/${runnable.length} landed); in-flight role work was interrupted; reason: ${cause}`,
    )
    return stoppedReport(deps.toolCalling, plan.slug, {
      situation: `: ${landed}/${runnable.length} task(s) landed`,
      cause,
      kept: "in-flight role work was interrupted and only landed tasks are kept",
      planBranch,
    })
  }
  const unfinished = runnable.filter((task) => statuses.get(task.id) !== "done")
  if (failed.length === 0 && unfinished.length === 0) {
    return undefined
  }
  if (failed.length === 0) {
    // The checkpoint, dashboard and chat report name the same cause.
    const cause = await persistFailure(
      deps,
      checkpoint,
      `unfinished task(s) ${unfinished.map((task) => task.id).join(", ")} have no runnable dependencies`,
    )
    return `failed: ${cause} — refusing to complete ${plan.slug}`
  }
  const blocked = runnable
    .filter((task) => statuses.get(task.id) !== "done" && !failed.includes(task.id))
    .map((task) => task.id)
  const reasons = failed.flatMap((id) => {
    const reason = checkpoint.tasks[id]?.failureReason
    if (reason) {
      return [`${id}: ${reason}`]
    }
    return []
  })
  // The checkpoint, dashboard and chat report name the same one-line cause; only the
  // chat report adds the rerun advice.
  const cause = await persistFailure(
    deps,
    checkpoint,
    `task(s) ${failed.join(", ")} did not complete${(blocked.length > 0 && `; task(s) ${blocked.join(", ")} were blocked by them`) || ""}${(reasons.length > 0 && `; ${reasons.join("; ")}`) || ""}`,
  )
  return `failed: ${cause} — the plan branch ${planBranch} keeps every landed task; resolve the blocker before rerunning ${implementInvocation(deps.toolCalling, plan.slug)} to retry the failed ones`
}

/**
 * Require integration acceptance and plan-record integrity before recording
 * and landing completion. Completion records and the landing use the plan the
 * acceptance was judged against, including an authorized amendment.
 */
async function integrateAndLand(
  runDeps: FactoryDeps,
  state: FactoryExecutionState,
): Promise<string> {
  const { config, log } = runDeps
  const { checkpoint, planBranch, integrationWorktree } = state
  const stopBeforeReview = await stopBeforeIntegration(runDeps, checkpoint, planBranch)
  if (stopBeforeReview) {
    return stopBeforeReview
  }
  const integration = await runIntegrationRounds(runDeps, checkpoint, integrationWorktree)
  let concurrent: string | undefined
  if (integration.ok) {
    concurrent = ""
  } else {
    ;({ concurrent } = integration)
  }
  const stopAfterReview = await stopAfterIntegration(runDeps, checkpoint, planBranch, concurrent)
  if (stopAfterReview) {
    return stopAfterReview
  }
  if (!integration.ok) {
    const detail = await persistFailure(
      runDeps,
      checkpoint,
      `${integration.detail}${lastIntegrationAction(checkpoint, integration.detail)}`,
    )
    return `failed: integration review did not close (${detail}) — the plan branch ${planBranch} is not landed; every task stays landed; resolve the reported blocker before rerunning ${implementInvocation(runDeps.toolCalling, runDeps.plan.slug)} to retry only this stage`
  }
  const deps = { ...runDeps, plan: integration.plan }
  const { plan } = deps
  log(`integration review accepted; landing the plan on ${config.baseBranch}.`)
  const recordIssue = await planRecordIssue(plan, checkpoint, integrationWorktree)
  if (recordIssue) {
    return `failed: ${await persistFailure(deps, checkpoint, recordIssue)}`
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
    deps.log("all runnable tasks landed; starting integration gates and review.")
    return undefined
  }
  return stoppedReport(deps.toolCalling, plan.slug, {
    situation: " before integration review",
    cause: await persistStop(deps, checkpoint),
    kept: STOPPED_UNLANDED,
    planBranch,
  })
}

/** Persist and report a stop seen after integration review, naming any `concurrent` review failure. */
async function stopAfterIntegration(
  deps: FactoryDeps,
  checkpoint: Checkpoint,
  planBranch: string,
  concurrent?: string,
): Promise<string | undefined> {
  const { plan } = deps
  if (!(await runStopRequested(deps))) {
    return undefined
  }
  const cause = await persistStop(deps, checkpoint, concurrent)
  const attempted = `${checkpoint.integration?.rounds ?? 0} round(s) attempted`
  return stoppedReport(deps.toolCalling, plan.slug, {
    situation: ` after integration review (${attempted}${lastIntegrationAction(checkpoint)})`,
    cause,
    kept: STOPPED_UNLANDED,
    planBranch,
  })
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
  if (issues.length === 0) {
    return undefined
  }
  return `the plan record ${plan.relPath} changed during the run — ${issues.join("; ")} — refusing to land ${plan.slug}; the plan branch ${checkpoint.planBranch} is preserved`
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
    `completed ${runnable.length}/${runnable.length}${(skipped.length > 0 && `, ${skipped.length} gated skipped`) || ""}; integration rounds ${integration.rounds}${(followUps.length > 0 && `; follow-ups (${followUps.length} minor integration finding(s)): ${followUps.join("; ")}`) || ""}`,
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
  // Hook-free, so no repository hook can rewrite the accepted tree after acceptance.
  return commitAll(integrationWorktree, `chore: record completion of ${plan.slug}`, {
    withoutHooks: true,
  })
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
      `refused: base checkout ${root} is on ${branchLabel(branch)}, not ${config.baseBranch}; ${LANDING_BASE_PRESERVED}`,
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
  await publishProgress(deps, {
    stage: "landing",
    label: "landing plan",
    completed: 0,
    total: 1,
    startedAt: landingStarted,
  })
  const taskLines = runnable
    .filter((task) => statuses.get(task.id) === "done")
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
  await assertLandedTree(root, integration.head)
  const landed = await revParse(root, "HEAD")
  // The base already holds the landing, so the landed phase is persisted
  // before any cleanup: a crash during cleanup can never leave a non-landed
  // checkpoint on a moved base.
  checkpoint.phase = "landed"
  await saveCheckpoint(root, checkpoint)
  await cleanUpLandedPlan(deps, planBranch, integrationWorktree)
  await publishProgress(
    deps,
    { stage: "landing", label: "landing plan", completed: 1, total: 1, startedAt: landingStarted },
    "landed activity",
  )
  try {
    if (!(await migrateLocalSettings(root))) {
      deps.log("local settings migration deferred: the base checkout has uncommitted changes")
    }
  } catch (error) {
    deps.log(`local settings migration failed: ${errorMessage(error)}`)
  }
  let choice: string
  if (skipped.length > 0) {
    choice = `, ${skipped.length} gated task(s) skipped`
  } else {
    choice = ""
  }
  return `completed: plan ${plan.slug} — ${runnable.length}/${runnable.length} task(s) landed${choice}, integration review closed after ${integration.rounds} round(s), landed on ${config.baseBranch} as ${shortOid(landed)} (${config.landStrategy})${followUpReport(integration.followUps, plan)}`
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
  const { root } = deps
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
    deps.log(`${label} failed: ${errorMessage(error)}`),
  )
}

/** One single-line `[severity] title (file)` entry per accepted minor finding, in review order. */
function followUpEntries(findings: readonly Finding[]): string[] {
  return findings.map(
    (finding) =>
      `[${finding.severity ?? NON_BLOCKING_SEVERITY}] ${singleLine(finding.title)}${(finding.file && ` (${singleLine(finding.file)})`) || ""}`,
  )
}

/** Collapse reviewer-supplied text to one line so it cannot break a record or commit layout. */
function singleLine(text: string): string {
  return text.replace(WHITESPACE_RUN_PATTERN, " ").trim()
}

/** The completion report's follow-up suffix, naming where the host recorded them. */
function followUpReport(findings: readonly Finding[], plan: Plan): string {
  const entries = followUpEntries(findings)
  if (entries.length === 0) {
    return ""
  }
  return `; ${entries.length} minor follow-up(s) recorded in ${plan.relPath}/${PLAN_STATUS_DOCUMENT} and the landing commit: ${entries.join("; ")}`
}

/** A landing commit body section listing accepted minor findings, or nothing when there are none. */
function followUpSection(findings: readonly Finding[]): string {
  const entries = followUpEntries(findings)
  if (entries.length === 0) {
    return ""
  }
  return `Follow-ups (minor integration findings accepted at review):\n${entries.map((entry) => `- ${entry}`).join("\n")}\n`
}

function formatLandedTask(task: Task, checkpoint: Checkpoint): string {
  const landingOid = checkpoint.tasks[task.id]?.landingOid
  let choice2: string
  if (landingOid) {
    choice2 = ` (merged as ${landingOid})`
  } else {
    choice2 = ""
  }
  return `- ${task.id}: ${task.title}${choice2}`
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
    let choice4: string[]
    if (followUps) {
      choice4 = ["-m", followUps.trimEnd()]
    } else {
      choice4 = []
    }
    await undoFailedLanding(
      root,
      ["merge", "--abort"],
      gitOk(root, [
        ...WITHOUT_HOOKS,
        "merge",
        "--no-ff",
        head,
        "-m",
        `chore: merge plan ${plan.slug}`,
        ...choice4,
      ]),
    )
    return
  }
  await undoFailedLanding(
    root,
    SQUASH_UNDO,
    gitOk(root, [...WITHOUT_HOOKS, "merge", "--squash", head]),
  )
  await commitSquashedPlan(
    root,
    { planBranch, head },
    `chore: land plan ${plan.slug}\n\nPlan ${plan.relPath} executed by the makina factory: ${runnable.length} task(s) landed, integration review closed after ${integration.rounds} round(s)${(skipped.length > 0 && `, ${skipped.length} gated task(s) skipped`) || ""}.\n\nTasks:\n${taskLines}\n\nGates:\n${gates.map((gate) => `- ${gate.name}: ${gate.command}`).join("\n")}\n${(followUps && `\n${followUps}`) || ""}`,
  )
}

/** Paths a `git diff --name-only` invocation names, with renames split into deletion and addition. */
function diffPaths(root: string, args: string[]): Promise<string[]> {
  return diffNameOnly(root, ["--no-renames", ...args])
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
    let choice5: string
    if (unexpected.length > 0) {
      choice5 = `; unexpected staged path(s): ${unexpected.join(", ")}`
    } else {
      choice5 = ""
    }
    let choice6: string
    if (missing.length > 0) {
      choice6 = `; missing plan path(s): ${missing.join(", ")}`
    } else {
      choice6 = ""
    }
    throw new Error(
      `refusing to land ${planBranch}: the squash index does not match the plan branch${choice5}${choice6} — the base checkout keeps the uncommitted squash for inspection and the plan branch is preserved`,
    )
  }
  await undoFailedLanding(
    root,
    SQUASH_UNDO,
    gitOk(root, [...WITHOUT_HOOKS, "commit", "-m", message]),
  )
}

/** Discards a failed squash landing's staged changes; the base checkout was clean before it. */
const SQUASH_UNDO = ["reset", "--merge"]

/**
 * Await one base-landing Git step; when it fails, run `undo` (best effort, its
 * own failure ignored) before rethrowing, so a refused landing never leaves
 * MERGE_HEAD or a staged merge in the user's base checkout. Every landing
 * command runs with hooks disabled, so this covers Git's own refusals.
 */
async function undoFailedLanding(
  root: string,
  undo: string[],
  step: Promise<string>,
): Promise<void> {
  try {
    await step
  } catch (error) {
    await git(root, undo).catch(noop)
    throw error
  }
}

/**
 * The landing must reproduce the verified head's tree exactly: the base was
 * pinned to the run's base before landing, so either strategy yields that
 * tree, and any difference fails closed before the landed phase is recorded.
 * @throws {Error} Naming the landing commit and the verified head when their trees differ.
 */
async function assertLandedTree(root: string, head: string): Promise<void> {
  const [landed, verified] = await Promise.all([
    revParse(root, "HEAD^{tree}"),
    revParse(root, `${head}^{tree}`),
  ])
  if (landed !== verified) {
    const landing = shortOid(await revParse(root, "HEAD"))
    throw new Error(
      `refused: the landing commit ${landing} on the base does not hold the verified tree of ${shortOid(head)}; the landing is left unrecorded for inspection and the plan branch is preserved`,
    )
  }
}

export type { StoppedReportFacts }
export {
  finalizeFactoryRun,
  lastIntegrationAction,
  manualResumeAdvice,
  migrateLocalSettings,
  STOPPED_REPORT_SEPARATOR,
  stoppedReport,
}

import { saveCheckpoint } from "./checkpoint.ts"
import type { Checkpoint } from "./checkpointTypes.ts"
import { errorMessage } from "./errorMessage.ts"
import { removeBuildDirectory } from "./execution.ts"
import { publishProgress } from "./factoryActivity.ts"
import { assertOwnedBranchCheckout, branchLabel } from "./factoryContext.ts"
import { migrateLocalSettings } from "./factoryLocalSettings.ts"
import { assertLandedTree, mergePlan } from "./factoryMerge.ts"
import type { FactoryDeps, FactoryExecutionState, IntegrationAcceptance } from "./factoryTypes.ts"
import { gitOk, shortOid } from "./git.ts"
import { branchHead, currentBranch, revParse } from "./gitRepository.ts"
import { statusClean } from "./gitStatus.ts"
import { type CleanupStep, runCleanupSteps, serializedWorktree } from "./gitWorktree.ts"
import { finalSweepChecks } from "./planChecks.ts"
import { roleMilestone } from "./sessionActivity.ts"
import { INTEGRATION_CARD, reportTaskStage } from "./taskStages.ts"
import type { Task } from "./types.ts"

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

/** Posts one landing step to the invoking conversation before the step runs. */
function announceLanding(deps: FactoryDeps, text: string): Promise<void> {
  return roleMilestone(deps.api, deps.invokingSessionID, text, { stage: "landing" })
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
  const { checkpoint, planBranch, integrationWorktree, runnable, skipped } = state
  const landingStarted = Date.now()
  reportTaskStage(deps, INTEGRATION_CARD, "land")
  await publishProgress(deps, {
    stage: "landing",
    label: "landing plan",
    completed: 0,
    total: 1,
    startedAt: landingStarted,
  })
  const taskLines = landedTaskLines(state)
  await assertLandingBase(deps, checkpoint)
  await assertAcceptedPlanHead(deps, state, integration.head, "land the plan")
  await announceLanding(deps, `Landing plan ${plan.slug} on the base branch.`)
  await mergePlan({
    root,
    strategy: config.landStrategy,
    gates: finalSweepChecks(plan, config).gates,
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
  await announceLanding(deps, `Plan ${plan.slug} landed; cleaning up its branch and worktree.`)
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
  return `completed: plan ${plan.slug} — ${runnable.length}/${runnable.length} task(s) landed${choice}, final plan gates passed, landed on ${config.baseBranch} as ${shortOid(landed)} (${config.landStrategy})`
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
  reportTaskStage(deps, INTEGRATION_CARD, "teardown")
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

/** The tasks a finished plan landed, one `- id: title (merged as <oid>)` line each, as a landing lists them. */
function landedTaskLines(
  state: Pick<FactoryExecutionState, "checkpoint" | "runnable" | "statuses">,
): string {
  return state.runnable
    .filter((task) => state.statuses.get(task.id) === "done")
    .map((task) => formatLandedTask(task, state.checkpoint))
    .join("\n")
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

export {
  assertAcceptedPlanHead,
  assertLandingBase,
  cleanUpLandedPlan,
  landCompletedPlan,
  landedTaskLines,
}

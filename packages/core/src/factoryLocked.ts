import { join } from "node:path"
import { integrationWorktreePath, planBranchName, saveCheckpoint } from "./checkpoint.ts"
import type { Checkpoint } from "./checkpointTypes.ts"
import { releaseCheckoutInReview } from "./deliveryCheckout.ts"
import { errorMessage } from "./errorMessage.ts"
import { clearRunActivity, publishSetupStep } from "./factoryActivity.ts"
import { INTERRUPTED_BEFORE_START } from "./factoryAdmission.ts"
import { initializeCheckpoint } from "./factoryCheckpoint.ts"
import { repairFactoryPlanRecord } from "./factoryContext.ts"
import { finalizeFactoryRun } from "./factoryFinalize.ts"
import { stoppedReport } from "./factoryReport.ts"
import {
  concurrentFailure,
  persistFailure,
  persistStop,
  runStopRequested,
  stopCause,
} from "./factoryStop.ts"
import type { FactoryDeps, LandingSerializer } from "./factoryTypes.ts"
import { registerIntegrationWorktree } from "./factoryWorktree.ts"
import { isFeedbackRun } from "./feedbackAdmission.ts"
import { runFeedbackRound } from "./feedbackRound.ts"
import { shortOid } from "./git.ts"
import { revParse } from "./gitRepository.ts"
import { journalFailure } from "./journal.ts"
import { createLandingSweeps } from "./landingSweeps.ts"
import { createLoadScaler } from "./loadScaling.ts"
import { loadPlan } from "./plan.ts"
import { heldCheckout } from "./planCorrectionRecord.ts"
import { runTracker } from "./planFollowers.ts"
import { preserveIntegrationEdits } from "./recoverPreserve.ts"
import { committedTaskLandings } from "./repair.ts"
import { fatalRunError } from "./selfRepair.ts"
import { createSerializer, forEachSequentially } from "./sequential.ts"
import { roleMilestone } from "./sessionActivity.ts"
import { cleanUpLandedTask } from "./taskLanding.ts"
import { createTaskPool, landedCount, runnableTasks, runTaskWorkers } from "./taskPool.ts"
import { reportTaskStage } from "./taskStages.ts"
import { createTaskUpdates } from "./taskUpdate.ts"
import { tokenRecorder } from "./tokenUsage.ts"
import type { Plan } from "./types.ts"
import { UnrestoredCheckoutError } from "./unrestoredCheckoutError.ts"

/**
 * Run under the caller's lock from the checkpoint `saved` there (undefined for
 * a fresh run) and persist the failed phase before propagating lifecycle errors.
 */
async function runLockedFactory(deps: FactoryDeps, saved: Checkpoint | undefined): Promise<string> {
  const { root, plan, config, log } = deps
  if (await runStopRequested(deps)) {
    return stoppedBeforeStart(deps)
  }
  const { slug } = plan
  if (saved?.phase === "landed") {
    return `nothing to run: plan ${slug} is already landed`
  }
  // A delivered plan runs only as a feedback round: no task runs again and nothing lands locally.
  if (isFeedbackRun(saved) && saved !== undefined) {
    const report = await runFeedbackRound(deps, saved)
    // The round attached the plan checkout; a run that rests in review again gives it up.
    await releaseCheckoutInReview(deps)
    return report
  }
  await publishSetupStep(deps, "Checking the integration checkout for interrupted edits.")
  await announceRunStep(
    deps,
    `Makina run: checking the integration checkout of ${slug} for interrupted edits.`,
    "preserve",
  )
  const preserved = await preserveIntegrationEdits(root, plan, config, log)
  if (preserved) {
    log(
      `Preserved unaccepted interrupted integration edits at ${preserved}; fresh final plan gates remain required`,
    )
  }
  const planBranch = planBranchName(slug)
  const integrationWorktree = integrationWorktreePath(root, slug)
  const checkpoint = await initializeCheckpoint(deps, saved, planBranch, integrationWorktree)
  try {
    return await runActiveFactory(deps, checkpoint, planBranch, integrationWorktree)
  } catch (error) {
    journalFailure("run", error, { plan: deps.plan.slug })
    // The base already holds a landed plan; a late failure must never rewrite it as failed or stopped.
    if (checkpoint.phase === "landed") {
      throw error
    }
    if (await runStopRequested(deps)) {
      const cause = await persistStop(deps, checkpoint, concurrentFailure(error, deps.signal))
      return stoppedCheckpointReport(deps, checkpoint, cause)
    }
    const fault = fatalRunError(error, { planPath: slug })
    if (fault) {
      checkpoint.fatalHostFault = true
      await persistFailure(deps, checkpoint, fault.message).catch((saveError: unknown) =>
        log(`could not record the host fault for ${slug}: ${errorMessage(saveError)}`),
      )
      throw fault
    }
    await persistFailure(deps, checkpoint, errorMessage(error))
    throw error
  }
}

/**
 * Name the stop observed after admission but before the locked run began
 * (for example while the local settings migration committed on the base):
 * a kill-switch marker or dashboard stop names its source, and only the
 * caller's own interruption keeps the plain {@link INTERRUPTED_BEFORE_START}
 * report, so its prefix is never repeated. No task or review work ran.
 */
function stoppedBeforeStart(deps: FactoryDeps): string {
  const reason: unknown = deps.signal?.reason
  if (
    deps.signal?.aborted &&
    reason instanceof Error &&
    reason.message === INTERRUPTED_BEFORE_START
  ) {
    return INTERRUPTED_BEFORE_START
  }
  return `stopped safely before starting: ${stopCause(deps)}`
}

/** Name the stop cause and landed tasks after an interrupted run. */
function stoppedCheckpointReport(deps: FactoryDeps, checkpoint: Checkpoint, cause: string): string {
  const runnable = runnableTasks(deps.plan)
  const landed = landedCount(runnable, (task) => checkpoint.tasks[task.id]?.stage === "done")
  return stoppedReport(deps.toolCalling, deps.plan.slug, {
    situation: `: ${landed}/${runnable.length} task(s) landed`,
    cause,
    kept: "the plan is not landed",
    planBranch: checkpoint.planBranch,
  })
}

/** Show one host step of the run's start in the main chat, awaited so it precedes the step. */
function announceRunStep(deps: FactoryDeps, text: string, stage: string): Promise<void> {
  return roleMilestone(deps.api, deps.invokingSessionID, text, { stage })
}

/**
 * Create the plan branch's integration checkout, settle its plan record and load the plan as
 * that checkout holds it. Each step is announced before it runs.
 */
async function openIntegrationCheckout(
  deps: FactoryDeps,
  checkpoint: Checkpoint,
  planBranch: string,
  integrationWorktree: string,
): Promise<{ activePlan: Plan; activeDeps: FactoryDeps }> {
  const { plan } = deps
  await publishSetupStep(deps, "Creating the integration checkout.")
  await announceRunStep(
    deps,
    `Makina run: creating the integration checkout of ${plan.slug} on ${planBranch}.`,
    "setup",
  )
  await registerIntegrationWorktree(deps, planBranch, integrationWorktree, checkpoint.base)
  await publishSetupStep(deps, "Checking the plan record against its checkout.")
  await announceRunStep(
    deps,
    `Makina run: checking the plan record of ${plan.slug} against its checkout.`,
    "setup",
  )
  await repairFactoryPlanRecord(deps, checkpoint, integrationWorktree)
  const activePlan = await loadPlan(join(integrationWorktree, plan.relPath))
  activePlan.relPath = plan.relPath
  const activeDeps = {
    ...deps,
    plan: activePlan,
    recordTokens: tokenRecorder(checkpoint, {
      total: "integrationTokens",
      stages: "integrationTokenStages",
    }),
  }
  return { activePlan, activeDeps }
}

/**
 * The run's landing chain: only host-owned plan-branch mutations are serialized, since role children
 * have independent turns. Once one of them finds the plan checkout cannot be returned to the state
 * the host pinned, every later one is refused with that failure, so no landing is committed on it.
 * One that ends with a plan gate correction or a gate's approved fix still recorded on the
 * checkpoint, as a stop does when the checkout could not be returned, refuses every later one the
 * same way.
 */
function landingChain(checkpoint: Checkpoint): LandingSerializer {
  const chain = createSerializer()
  let left: UnrestoredCheckoutError | undefined
  return (work) =>
    chain(async () => {
      if (left !== undefined) {
        throw left
      }
      if (checkpoint.planCorrection !== undefined) {
        throw new UnrestoredCheckoutError(heldCheckout(checkpoint.planCorrection))
      }
      try {
        return await work()
      } catch (error) {
        if (error instanceof UnrestoredCheckoutError) {
          left = error
        }
        throw error
      }
    })
}

/** The last setup step: adopt what already landed. From here the tasks are the work, and their cards show it. */
async function adoptBeforeTasks(
  deps: FactoryDeps,
  checkpoint: Checkpoint,
  integrationWorktree: string,
): Promise<void> {
  await publishSetupStep(deps, "Checking for landed tasks not yet recorded.")
  await adoptCommittedLandings(deps, checkpoint, integrationWorktree)
  await clearRunActivity(deps)
}

async function runActiveFactory(
  deps: FactoryDeps,
  checkpoint: Checkpoint,
  planBranch: string,
  integrationWorktree: string,
): Promise<string> {
  const { activePlan, activeDeps } = await openIntegrationCheckout(
    deps,
    checkpoint,
    planBranch,
    integrationWorktree,
  )
  await adoptBeforeTasks(activeDeps, checkpoint, integrationWorktree)
  const pool = createTaskPool(activePlan, checkpoint)
  pool.onHold = (queued, active, note) =>
    roleMilestone(
      activeDeps.api,
      activeDeps.invokingSessionID,
      `Holding ${queued} queued task(s) while ${active} run. ${note}.`,
      { stage: "queue" },
    )
  const { root, config, log } = deps
  const tracker = runTracker({ root, config, slug: activePlan.slug, log })
  const updates = createTaskUpdates(activeDeps, checkpoint, tracker, {
    done: landedCount(activePlan.tasks, (task) => task.status === "done"),
    total: activePlan.tasks.length,
  })
  const serialized = landingChain(checkpoint)
  const contract = { plan: activePlan }
  const sweeps = createLandingSweeps(activeDeps, {
    checkpoint,
    serialized,
    contract,
    integrationWorktree,
    unlanded: () => pool.runnable.filter((task) => pool.statuses.get(task.id) !== "done").length,
  })
  try {
    await runTaskWorkers(
      { ...activeDeps, onTaskLanded: updates.landed },
      {
        pool,
        checkpoint,
        serialized,
        contract,
        scaler: createLoadScaler(activeDeps.config, activeDeps.log, activeDeps.loadSample),
        onLanded: sweeps.afterLanding,
      },
    )
  } finally {
    // No landing sweep outlives the workers: the final plan gates, and the settlement of a
    // worker's failure, find a plan checkout and a checkpoint no sweep is still working on.
    await Promise.all([sweeps.settled(), updates.drain()])
  }
  // A task's plan amendment moved the approved contract the integration judges.
  return finalizeFactoryRun(
    { ...activeDeps, plan: contract.plan },
    {
      ...pool,
      tracker,
      checkpoint,
      serialized,
      planBranch,
      integrationWorktree,
    },
  )
}

/**
 * Landing commits a task's done record on the plan branch before saving its
 * checkpoint completion, so a crash between them leaves a landing the
 * checkpoint lacks. Under the run lock, before the task pool is built, every
 * task the checkpoint does not mark done is judged as in-run record repair
 * judges it ({@link committedTaskLandings}): a verified landing is adopted
 * into the checkpoint, saved once, and its checkout cleaned up as a normal
 * landing would, so the pool, the plan record and the checkpoint agree.
 * @throws {Error} When a committed done record names a landing that cannot be verified.
 */
async function adoptCommittedLandings(
  deps: FactoryDeps,
  checkpoint: Checkpoint,
  integrationWorktree: string,
): Promise<void> {
  const { root, plan, log } = deps
  const head = await revParse(integrationWorktree, "HEAD")
  const pending = plan.tasks.filter((task) => checkpoint.tasks[task.id]?.stage !== "done")
  const landings = await committedTaskLandings(
    { worktree: integrationWorktree, checkpoint, planDir: plan.relPath, head, judge: "repair" },
    pending,
  )
  const adopted = pending.flatMap((task) => {
    const oid = landings.get(task.id)
    const entry = checkpoint.tasks[task.id]
    if (oid && entry) {
      return [{ task, entry, oid }]
    }
    return []
  })
  if (adopted.length === 0) {
    return
  }
  for (const { task, entry, oid } of adopted) {
    checkpoint.tasks[task.id] = { ...entry, stage: "done", landingOid: oid, finishedAt: Date.now() }
  }
  await saveCheckpoint(root, checkpoint)
  await forEachSequentially(adopted, async ({ task, oid }) => {
    log(
      `task ${task.id}: adopted landing ${shortOid(oid)} recorded on ${checkpoint.planBranch} before its checkpoint save`,
    )
    await cleanUpLandedTask(deps, { checkpoint, task })
    reportTaskStage(deps, task.id, "done")
  })
}

export { runLockedFactory }

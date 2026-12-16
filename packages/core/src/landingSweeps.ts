/**
 * Repository invariants checked after landings while other tasks still run. A landing that breaks the
 * combined plan tree is corrected then, by the gates' approved fixes and the in-run correction,
 * so later tasks fork from a tree that passes and nothing is left to fail in layers at the end.
 * The sweeps run in the landing chain, one for every landing that arrived since the last began,
 * and only while one whole sweep stays within `planGateSeconds` (zero turns them off): a longer
 * plan tier runs once, after the last task, so its cost never grows with the plan's task count.
 */
import { saveCheckpoint } from "./checkpoint.ts"
import type { Checkpoint } from "./checkpointTypes.ts"
import { errorMessage } from "./errorMessage.ts"
import { clearRunActivity } from "./factoryActivity.ts"
import { runStopRequested } from "./factoryStop.ts"
import type { FactoryDeps, LandingSerializer, PlanContract } from "./factoryTypes.ts"
import { landingChecks } from "./planChecks.ts"
import { LANDING_SWEEP, runPlanTier } from "./planTierSweep.ts"
import { formatDuration } from "./progress.ts"
import { roleMilestone } from "./sessionActivity.ts"
import { INTEGRATION_CARD, reportTaskStage } from "./taskStages.ts"

const MILLISECONDS_PER_SECOND = 1000

/** The run a landing sweep judges: its checkpoint, landing chain, current contract and plan checkout. */
interface LandingSweepRun {
  checkpoint: Checkpoint
  serialized: LandingSerializer
  contract: PlanContract
  integrationWorktree: string
  /** How many runnable tasks have not landed; the final plan gates judge the tree once none is left. */
  unlanded: () => number
}

/** The sweeps of one run: asked for after each landing, and awaited before the final plan gates. */
interface LandingSweeps {
  /** Ask for a sweep of the plan tree a landing just changed; one queued sweep serves every landing before it starts. */
  afterLanding: () => void
  /** Settles once no sweep is queued or running. */
  settled: () => Promise<void>
}

/**
 * The landing sweeps of one run. A sweep's own failure is logged, ends the run's landing sweeps and
 * never fails the run.
 */
function createLandingSweeps(deps: FactoryDeps, run: LandingSweepRun): LandingSweeps {
  let queued = false
  let ended =
    deps.config.planGateSeconds === 0 || !deps.config.gates.some((gate) => gate.afterLanding)
  let last: Promise<void> = Promise.resolve()
  const sweep = async (): Promise<void> => {
    queued = false
    if (ended || run.unlanded() === 0 || (await runStopRequested(deps))) {
      return
    }
    let sweptAgain = false
    try {
      sweptAgain = await sweepLanding(deps, run)
    } finally {
      // A sweep that threw left a failure standing as well.
      ended = !sweptAgain
      // The plan checkout is at rest again: its card leaves the run views until the next sweep.
      reportTaskStage(deps, INTEGRATION_CARD, "done", { note: LANDING_SWEEP.label })
      await clearRunActivity(deps)
    }
  }
  return {
    afterLanding: () => {
      if (queued || ended) {
        return
      }
      queued = true
      last = run.serialized(sweep).catch((error: unknown) => {
        // A stop ends the sweep with the run; anything else is the sweep's own failure.
        deps.log(`plan gates after a landing did not complete: ${errorMessage(error)}`)
      })
    },
    settled: () => last,
  }
}

/**
 * Sweep the plan tree once for the landings so far.
 * @returns Whether later landings are swept too: false once a sweep is too long for the run, the
 *   plan declares no plan-tier gate, or a failure stood that the final plan gates must judge.
 */
async function sweepLanding(deps: FactoryDeps, run: LandingSweepRun): Promise<boolean> {
  const { checkpoint, contract, integrationWorktree } = run
  const limitMs = deps.config.planGateSeconds * MILLISECONDS_PER_SECOND
  const measured = checkpoint.planTierMs ?? 0
  if (measured > limitMs) {
    deps.log(
      `plan gates after a landing: one sweep took ${formatDuration(measured)}, longer than the ${formatDuration(limitMs)} a landing is swept within; the plan tier runs once, after the last task`,
    )
    return false
  }
  const { plan } = contract
  const { gates, repeats } = landingChecks(plan, deps.config)
  if (gates.length === 0) {
    return false
  }
  // Measure the whole time the tier holds the landing chain, including fixes and corrections.
  const started = performance.now()
  const outcome = await runPlanTier({ ...deps, plan }, checkpoint, integrationWorktree, {
    gates,
    repeats,
    occasion: LANDING_SWEEP,
  })
  checkpoint.planTierMs = Math.ceil(performance.now() - started)
  await saveCheckpoint(deps.root, checkpoint)
  if (!("failures" in outcome)) {
    return true
  }
  const names = outcome.failures.map((failure) => failure.name).join(", ")
  deps.log(
    `plan gates after a landing: ${names} still failing; the run continues and the final plan gates judge the plan`,
  )
  await roleMilestone(
    deps.api,
    deps.invokingSessionID,
    `Plan gates after a landing: ${names} still failing on the combined plan tree; the run continues and the final plan gates judge the plan.`,
    { stage: "gate", passed: false },
  )
  return false
}

export type { LandingSweeps }
export { createLandingSweeps }

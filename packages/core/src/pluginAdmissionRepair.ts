/** The background automatic repair of a plan whose admission was refused for a defect of the plan itself. */
import { backgroundRunKey } from "./backgroundRun.ts"
import { errorMessage } from "./errorMessage.ts"
import { implementInvocation } from "./permissions.ts"
import type { RunDependencies, RunEnding, RunSupervision } from "./pluginContract.ts"
import { deliverRunReport, repairStop, selfRepairUnloadedNotice } from "./pluginRunReport.ts"
import { repairFailedRun } from "./pluginSelfRepair.ts"
import { freshBudget } from "./selfRepair.ts"
import { notifier } from "./sessionActivity.ts"
import { trackRunEnding } from "./supervisedRuns.ts"
import type { ToolCalling } from "./types.ts"

/**
 * Repair a plan whose admission was refused for a defect of the plan itself,
 * then start it, in the background: the refusal is the blocker the automatic
 * repair removes, and the run it starts is supervised and reported like any
 * other. The invoking location stays loaded and unload waits until the repair
 * either hands its run over or ends; a repair a stop or unload ended is
 * reported with the refusal it was repairing. `priorAttempts` is `attempts.prior`
 * of {@link repairFailedRun}.
 *
 * The returned promise settles once the repair ended and, when it handed over a run,
 * that run settled and was reported; it resolves with how the plan ended, as
 * {@link deliverRunReport} does, so a caller waiting on the plan waits through its repair.
 */
function repairRefusedAdmission(
  deps: RunDependencies,
  refusal: string,
  supervision: RunSupervision,
  priorAttempts: number | undefined,
): Promise<RunEnding> {
  const { api, log } = deps
  const { relPath: planPath } = deps.plan
  const releaseLocation = supervision.keepRunLocationLoaded?.(deps) ?? (() => Promise.resolve())
  let ending: RunEnding = "unfinished"
  const repair = async (): Promise<RunEnding> => {
    try {
      const budget = supervision.repairBudget ?? freshBudget()
      const repaired = await repairFailedRun(deps, refusal, supervision, {
        prior: priorAttempts,
        budget,
      })
      if ("outcome" in repaired) {
        return deliverRunReport(
          deps,
          repaired.outcome,
          { ...supervision, repairBudget: budget },
          priorAttempts ?? 0,
        )
      }
      if (repaired.kind === "yielded") {
        return "unfinished"
      }
      const notify = notifier(api, deps.invokingSessionID)
      if (repaired.kind === "unloaded" && priorAttempts === undefined) {
        await notify.notice(admissionRepairUnloadedNotice(deps.toolCalling, planPath))
        return "unfinished"
      }
      if (repaired.kind === "unloaded") {
        await notify.notice(selfRepairUnloadedNotice(planPath))
        return "unfinished"
      }
      ending = repairStop(repaired).halted ?? "unfinished"
      await notify.report(
        `Makina factory report for ${planPath}:\n\n${refusal}\n\nAutomatic repair stopped: ${repaired.reason}`,
      )
      return ending
    } finally {
      await releaseLocation()
    }
  }
  const held = supervision.lifetime.hold(
    repair().catch((error: unknown): RunEnding => {
      log(`makina admission repair of ${planPath} failed: ${errorMessage(error)}`)
      return ending
    }),
  )
  trackRunEnding(backgroundRunKey(deps.root, deps.plan.slug), held)
  return held
}

/** The notice for a refused plan whose automatic repair a host unload interrupted before any run was saved. */
function admissionRepairUnloadedNotice(toolCalling: ToolCalling, planPath: string): string {
  return `The automatic repair of ${planPath} was interrupted by a host plugin reload before the run started; run ${implementInvocation(toolCalling, planPath)} to repair and start it again.`
}

export { admissionRepairUnloadedNotice, repairRefusedAdmission }

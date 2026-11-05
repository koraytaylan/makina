/** The background automatic repair of a plan whose admission was refused for a defect of the plan itself. */
import { errorMessage } from "./errorMessage.ts"
import { ignoreRejection } from "./noop.ts"
import { implementInvocation } from "./permissions.ts"
import type { RunDependencies, RunSupervision } from "./pluginContract.ts"
import { deliverRunReport, selfRepairUnloadedNotice } from "./pluginRunReport.ts"
import { repairFailedRun } from "./pluginSelfRepair.ts"
import { notifier } from "./sessionActivity.ts"
import type { ToolCalling } from "./types.ts"

/**
 * Repair a plan whose admission was refused for a defect of the plan itself,
 * then start it, in the background: the refusal is the blocker the automatic
 * repair removes, and the run it starts is supervised and reported like any
 * other. The invoking location stays loaded and unload waits until the repair
 * either hands its run over or ends; a repair a stop or unload ended is
 * reported with the refusal it was repairing. `priorAttempts` is `attempts.prior`
 * of {@link repairFailedRun}.
 */
function repairRefusedAdmission(
  deps: RunDependencies,
  refusal: string,
  supervision: RunSupervision,
  priorAttempts: number | undefined,
): void {
  const { api, log } = deps
  const { relPath: planPath } = deps.plan
  const releaseLocation = supervision.keepRunLocationLoaded?.(deps) ?? (() => Promise.resolve())
  const repair = async (): Promise<void> => {
    try {
      const repaired = await repairFailedRun(deps, refusal, supervision, { prior: priorAttempts })
      if ("outcome" in repaired) {
        deliverRunReport(deps, repaired.outcome, supervision, priorAttempts ?? 0)
        return
      }
      if (repaired.kind === "yielded") {
        return
      }
      const notify = notifier(api, deps.invokingSessionID)
      if (repaired.kind === "unloaded" && priorAttempts === undefined) {
        await notify.notice(admissionRepairUnloadedNotice(deps.toolCalling, planPath))
        return
      }
      if (repaired.kind === "unloaded") {
        await notify.notice(selfRepairUnloadedNotice(planPath))
        return
      }
      await notify.report(
        `Makina factory report for ${planPath}:\n\n${refusal}\n\nAutomatic repair stopped: ${repaired.reason}`,
      )
    } finally {
      await releaseLocation()
    }
  }
  ignoreRejection(
    supervision.lifetime.hold(
      repair().catch((error: unknown) =>
        log(`makina admission repair of ${planPath} failed: ${errorMessage(error)}`),
      ),
    ),
  )
}

/** The notice for a refused plan whose automatic repair a host unload interrupted before any run was saved. */
function admissionRepairUnloadedNotice(toolCalling: ToolCalling, planPath: string): string {
  return `The automatic repair of ${planPath} was interrupted by a host plugin reload before the run started; run ${implementInvocation(toolCalling, planPath)} to repair and start it again.`
}

export { admissionRepairUnloadedNotice, repairRefusedAdmission }

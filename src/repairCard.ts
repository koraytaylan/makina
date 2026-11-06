/** What a host that drives a repair's stages shows on the target plan's card. */
import { errorMessage } from "./errorMessage.ts"
import type { TaskStageEvent } from "./factoryTypes.ts"
import type { RepairModels } from "./repairRoles.ts"
import { REPAIR_CARD } from "./taskStages.ts"

/** Reports one stage of a repair, with what the card says about it. */
type RepairStageReport = (stage: string, note?: string) => void

/** A pass's note: its number, then why the last one did not close the repair. */
function repairPassNote(pass: number, lastFailure?: string): string {
  const cause = lastFailure?.split("\n").at(1)
  return [`pass ${pass}`, cause].filter(Boolean).join(": ")
}

/** The stage report of a repair, on the card of its first target plan; a repair of a draft has none. */
function repairStageReport(
  host: {
    readonly drivesStages?: true
    readonly onTaskStage?: (event: TaskStageEvent) => void
  },
  run: { readonly targets: readonly string[]; readonly models: RepairModels },
): RepairStageReport | undefined {
  const [plan] = run.targets
  const { onTaskStage } = host
  if (!host.drivesStages || plan === undefined || onTaskStage === undefined) {
    return undefined
  }
  const model = run.models.architect
  return (stage, note) => {
    onTaskStage({ plan, task: REPAIR_CARD, stage, at: Date.now(), note, model })
  }
}

/** Report how a host-driven repair ended, then hand on its result or failure unchanged. */
async function reportedRepairDrive<
  Result extends { readonly outcome: { ok: boolean; detail: string } },
>(drive: Promise<Result>, report: RepairStageReport | undefined): Promise<Result> {
  try {
    const result = await drive
    let stage = "failed"
    if (result.outcome.ok) {
      stage = "done"
    }
    report?.(stage, result.outcome.detail)
    return result
  } catch (error) {
    report?.("stopped", errorMessage(error))
    throw error
  }
}

export type { RepairStageReport }
export { repairPassNote, repairStageReport, reportedRepairDrive }

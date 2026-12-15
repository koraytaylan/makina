/** What a repair's stages show on the target plan's card. */

import { appendDiagnostic } from "./diagnostics.ts"
import { errorMessage } from "./errorMessage.ts"
import type { TaskCardEvent } from "./factoryTypes.ts"
import type { GateProgress } from "./gateResult.ts"
import type { RepairModels } from "./repairRoles.ts"
import { roleMilestone } from "./sessionActivity.ts"
import type { SessionApi } from "./sessions.ts"
import { type CardAgentSink, cardAgentSink, REPAIR_CARD } from "./taskStages.ts"

/** Reports one stage of a repair, with what the card says about it. */
type RepairStageReport = (stage: string, note?: string) => void

/** A pass's note: its number, then why the last one did not close the repair. */
function repairPassNote(pass: number, lastFailure?: string): string {
  const cause = lastFailure?.split("\n").at(1)
  return [`pass ${pass}`, cause].filter(Boolean).join(": ")
}

/**
 * The plan whose card a repair reports on: its first target once admission has settled them,
 * else the scope an automatic repair names. A chat repair's plan is unknown until admission.
 */
function repairCardPlan(run: {
  readonly targets?: readonly string[]
  readonly scope?: readonly string[]
}): string | undefined {
  return run.targets?.[0] ?? run.scope?.[0]
}

/** The stage report of a repair, resolved dynamically against `run`'s targets or scope. */
function repairStageReport(
  host: { readonly onTaskStage?: (event: TaskCardEvent) => void },
  run: {
    readonly root: string
    readonly targets?: readonly string[]
    readonly scope?: readonly string[]
    readonly models?: RepairModels
  },
): RepairStageReport | undefined {
  const { onTaskStage } = host
  if (onTaskStage === undefined) {
    return undefined
  }
  return (stage, note) => {
    const plan = repairCardPlan(run)
    if (plan === undefined) {
      return
    }
    const model = run.models?.architect
    onTaskStage({ root: run.root, plan, task: REPAIR_CARD, stage, at: Date.now(), note, model })
  }
}

/**
 * The sink of the agents a repair's roles are, on the card of its first target plan; a repair of a
 * draft, or a host with no stage listener, has none.
 */
function repairAgentSink(
  host: { readonly onTaskStage?: (event: TaskCardEvent) => void },
  run: {
    readonly root: string
    readonly targets?: readonly string[]
    readonly scope?: readonly string[]
  },
): CardAgentSink | undefined {
  const plan = repairCardPlan(run)
  if (plan === undefined) {
    return undefined
  }
  return cardAgentSink({
    root: run.root,
    plan,
    card: REPAIR_CARD,
    onTaskStage: host.onTaskStage,
    log: appendDiagnostic,
  })
}

/** The stage a repair's admission reports under: the card's first track cell, set-up. */
const ADMISSION_STAGE = "setup"

/**
 * The stage an automatic repair reports while it waits before its next attempt: no role works, and
 * the card's note says how long the wait is and which attempt follows it.
 */
const REPAIR_WAIT_STAGE = "waiting"

/**
 * Show one admission step of a repair while it runs. Admission (settings, the model lookup,
 * scope, toolchains) happens before the host's stage drive, so without this a repair card
 * and its run show nothing for as long as those steps take. The step reaches the card of its
 * plan when known and the conversation as a milestone either way.
 */
function repairAdmissionReport(
  host: { readonly onTaskStage?: (event: TaskCardEvent) => void; readonly api: SessionApi },
  parentId: string,
  run: {
    readonly root: string
    readonly targets?: readonly string[]
    readonly scope?: readonly string[]
  },
): (note: string) => Promise<void> {
  const report = repairStageReport(host, run)
  return async (note) => {
    report?.(ADMISSION_STAGE, note)
    await roleMilestone(host.api, parentId, `Repair ${note}.`, {
      task: REPAIR_CARD,
      stage: ADMISSION_STAGE,
    })
  }
}

/** How a proof command's progress reads: a setup step is being prepared, a gate is being run. */
const PROOF_VERB: Readonly<Record<GateProgress["phase"], string>> = {
  setup: "preparing",
  gate: "running",
  fix: "applying",
}

/**
 * The report of one host continuation proof command as it starts: its step and exact command on
 * the repair card, and the same line in the main chat, awaited so the report precedes the command.
 */
function repairProofReport(
  api: SessionApi,
  parentId: string,
  report: RepairStageReport | undefined,
): (progress: GateProgress) => Promise<void> {
  return async (progress) => {
    const step = `${PROOF_VERB[progress.phase]} ${progress.step}: ${progress.command}`
    if (progress.kind === "output") {
      // A live line only refreshes the card; it posts no chat milestone and awaits nothing.
      report?.("proof", `${step} · ${progress.output ?? ""}`)
      return
    }
    let note = step
    if (progress.kind === "wait") {
      note = `queued, ${step} · ${progress.output ?? ""}`
    }
    report?.("proof", note)
    await roleMilestone(api, parentId, `Repair proof ${note}`, {
      stage: "proof",
      gate: progress.gate.name,
      phase: progress.phase,
    })
  }
}

/** Report a repair's terminal stage once, avoiding duplicate terminal transitions across drive/cleanup. */
function reportRepairTerminal(
  host: { readonly onTaskStage?: (event: TaskCardEvent) => void },
  run: {
    readonly root: string
    readonly targets?: readonly string[]
    readonly scope?: readonly string[]
    readonly models?: RepairModels
    cardSettled?: boolean
  },
  stage: "done" | "failed" | "stopped",
  detail?: string,
): void {
  if (run.cardSettled) {
    return
  }
  run.cardSettled = true
  repairStageReport(host, run)?.(stage, detail)
}

/** Report how a repair ended, then hand on its result or failure unchanged. */
async function reportedRepairDrive<
  Result extends { readonly outcome: { ok: boolean; detail: string } },
>(
  drive: Promise<Result>,
  report: RepairStageReport | undefined,
  onSettled?: () => void,
): Promise<Result> {
  try {
    const result = await drive
    let stage = "failed"
    if (result.outcome.ok) {
      stage = "done"
    }
    onSettled?.()
    report?.(stage, result.outcome.detail)
    return result
  } catch (error) {
    onSettled?.()
    report?.("stopped", errorMessage(error))
    throw error
  }
}

/**
 * Tracks whether the automatic repair's card currently rests in `REPAIR_WAIT_STAGE` so a stop or
 * unload that ends the backoff wait settles the repair card as `stopped`. A failing listener is
 * logged and never thrown.
 */
function repairWaitTracker(report: RepairStageReport | undefined, log?: (message: string) => void) {
  let waiting = false
  const emit = (stage: string, note: string): void => {
    try {
      report?.(stage, note)
    } catch (error) {
      log?.(`repair stage report failed: ${errorMessage(error)}`)
    }
  }
  return {
    wait(note: string): void {
      waiting = true
      emit(REPAIR_WAIT_STAGE, note)
    },
    beginRepair(): void {
      waiting = false
    },
    settle(reason: string): void {
      if (!waiting) {
        return
      }
      waiting = false
      emit("stopped", reason)
    },
  }
}

export type { RepairStageReport }
export {
  REPAIR_WAIT_STAGE,
  repairAdmissionReport,
  repairAgentSink,
  repairPassNote,
  repairProofReport,
  repairStageReport,
  repairWaitTracker,
  reportedRepairDrive,
  reportRepairTerminal,
}

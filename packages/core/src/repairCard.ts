/** What a repair's stages show on the target plan's card. */

import { appendDiagnostic } from "./diagnostics.ts"
import { errorMessage } from "./errorMessage.ts"
import type { PostGateMilestone } from "./factoryReporters.ts"
import type { TaskCardEvent } from "./factoryTypes.ts"
import type { GateProgress } from "./gateResult.ts"
import type { Operation } from "./operation.ts"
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

/** How the repair's own card words the note of each stage; a stage not named says its note. */
const STAGE_NOTES: Readonly<Record<string, (note: string) => string>> = {
  setup: (note) => `The repair ${note}.`,
  repair: (note) => `An architect repairs: ${note}`,
  review: (note) => `An independent architect reviews the repair: ${note}`,
  proof: (note) => `The host proves the repair: ${note}`,
}

/** The stages that end a repair, which its operation says by how it is settled. */
const END_STAGES: ReadonlySet<string> = new Set(["done", "failed", "stopped"])

/** Say a stage of the repair on its own card on the Now view. */
function reportToOperation(
  operation: Operation,
  stage: string,
  note: string | undefined,
  model: string | undefined,
): void {
  if (END_STAGES.has(stage)) {
    return
  }
  let words: string | undefined
  if (note !== undefined) {
    words = STAGE_NOTES[stage]?.(note) ?? note
  }
  operation.doing({ stage, note: words, model })
}

/**
 * The stage report of a repair: to its own operation from the start, and to the card of its plan once
 * its targets or scope name one.
 */
function repairStageReport(
  host: { readonly onTaskStage?: (event: TaskCardEvent) => void },
  run: {
    readonly root: string
    readonly targets?: readonly string[]
    readonly scope?: readonly string[]
    readonly models?: RepairModels
    readonly operation?: Operation
  },
): RepairStageReport | undefined {
  const { onTaskStage } = host
  if (onTaskStage === undefined && run.operation === undefined) {
    return undefined
  }
  return (stage, note) => {
    const model = run.models?.architect
    if (run.operation !== undefined) {
      reportToOperation(run.operation, stage, note, model)
    }
    const plan = repairCardPlan(run)
    if (plan !== undefined) {
      onTaskStage?.({ root: run.root, plan, task: REPAIR_CARD, stage, at: Date.now(), note, model })
    }
  }
}

/** A notice of a repair's role turn, to its operation's card and to the card of its plan. */
function repairNoticeReport(
  host: { readonly onTaskStage?: (event: TaskCardEvent) => void },
  run: {
    readonly root: string
    readonly targets?: readonly string[]
    readonly scope?: readonly string[]
    readonly operation?: Operation
  },
): (notice: string) => void {
  return (notice) => {
    run.operation?.log(notice)
    const plan = repairCardPlan(run)
    if (plan !== undefined) {
      host.onTaskStage?.({ root: run.root, plan, task: REPAIR_CARD, notice, at: Date.now() })
    }
  }
}

/**
 * The sink of the agents a repair's roles are: its own operation's card, and the card of its first
 * target plan.
 */
function repairAgentSink(
  host: { readonly onTaskStage?: (event: TaskCardEvent) => void },
  run: {
    readonly root: string
    readonly targets?: readonly string[]
    readonly scope?: readonly string[]
    readonly operation?: Operation
  },
): CardAgentSink | undefined {
  const plan = repairCardPlan(run)
  let card: CardAgentSink | undefined
  if (plan !== undefined) {
    card = cardAgentSink({
      root: run.root,
      plan,
      card: REPAIR_CARD,
      onTaskStage: host.onTaskStage,
      log: appendDiagnostic,
    })
  }
  const { operation } = run
  if (operation === undefined) {
    return card
  }
  return (agent) => {
    operation.agent(agent)
    card?.(agent)
  }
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
    readonly operation?: Operation
  },
): (note: string) => Promise<void> {
  return async (note) => {
    repairStageReport(host, run)?.(ADMISSION_STAGE, note)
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
 * the repair card immediately, with chat delivery independent of the proof.
 */
function repairProofReport(
  post: PostGateMilestone,
  report: RepairStageReport | undefined,
): (progress: GateProgress) => void {
  return (progress) => {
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
    post(`Repair proof ${note}`, {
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
  repairNoticeReport,
  repairPassNote,
  repairProofReport,
  repairStageReport,
  repairWaitTracker,
  reportedRepairDrive,
  reportRepairTerminal,
}

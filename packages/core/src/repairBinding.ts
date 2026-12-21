/** A repair's start notice and the binding of its host-driven driver. */
import type { TaskCardEvent } from "./factoryTypes.ts"
import type { ReadinessModelLookup } from "./feasibilityModels.ts"
import { ignoreRejection } from "./noop.ts"
import { commandArgument, repairCommandPrefixPattern } from "./patterns.ts"
import { MAKINA_PERMISSIONS, permissionCallName } from "./permissions.ts"
import { formatDuration } from "./progress.ts"
import { draftRepairPacket, repairPacket } from "./promptsRepair.ts"
import { repairAgentSink, repairNoticeReport, repairStageReport } from "./repairCard.ts"
import { RepairDriver } from "./repairDriver.ts"
import { type AdmittedRun, checkoutOf } from "./repairRun.ts"
import { roleMilestone } from "./sessionActivity.ts"
import type { SessionApi } from "./sessions.ts"
import type { ToolCalling } from "./types.ts"

/** Tell every role which plans the host itself will verify, whatever the reviewer names. */
function requiredTargetsNotice(targets: readonly string[]): string {
  let choice: string
  if (targets.length > 0) {
    choice = `${targets.join(", ")}: the independent review must name every one of these in targets, and the host verifies each of them after an ACCEPT. Repair only these plans. Other plans mentioned in instructions after -- are context only.`
  } else {
    choice =
      "None: no plan was named and no published plan has an unlanded saved run; the review must still name the plans it verified."
  }
  return `# Host-required repair targets\n${choice}`
}

/**
 * The notice the invoking chat's request carries once a repair is admitted: the host drives the
 * repair itself, and the chat waits for its verified result through the repair feedback tool,
 * named as its host calls it.
 */
function repairStartNotice(toolCalling: ToolCalling): string {
  if (toolCalling === "direct") {
    throw new Error(
      "refused: this host has no repair feedback channel, so a repair is started from its own command here",
    )
  }
  return `Makina has admitted this repair and drives it itself: an architect repairs the targeted plans and another architect independently reviews them read-only. Tell the user that you will update them based on this workflow's verified feedback, then call ${permissionCallName(toolCalling, MAKINA_PERMISSIONS.repairFeedback)} exactly once. Do not investigate, repair, spawn alternative workers, or start implementation yourself. Relay the host-verified outcome and remaining blockers after the tool completes; a worker's unsupported success claim is not acceptance. Explain plainly whether implementation can continue; do not present partial fixes as success or make the user manage checkpoints, saved baselines, or recovery internals.`
}

/** What binding a repair's driver needs from the repair agents: the API, model lookup and tool spelling. */
interface RepairHostDeps {
  readonly api: SessionApi
  readonly modelExists: ReadinessModelLookup
  readonly toolCalling: ToolCalling
  readonly onTaskStage?: (event: TaskCardEvent) => void
}

/** Bind this run's host repair driver, its workers parented on `parentId`. */
function bindRepairDriver(
  deps: RepairHostDeps,
  run: AdmittedRun,
  { parentId, signal }: { parentId: string; signal: AbortSignal },
) {
  let packet: string
  if (run.draft) {
    packet = draftRepairPacket({ record: run.draft, toolCalling: deps.toolCalling })
  } else {
    packet = repairPacket({
      root: checkoutOf(run),
      instructions: commandArgument(run.prompt.text, repairCommandPrefixPattern),
      toolCalling: deps.toolCalling,
    })
  }
  const notice = requiredTargetsNotice(run.targets)
  // The raw request leads so attachment mention offsets stay valid.
  const brief = `${run.prompt.text ?? ""}\n\n${packet}\n\n${notice}`
  const onCards = repairNoticeReport(deps, run)
  const report = (text: string): void => {
    onCards(text)
    ignoreRejection(roleMilestone(deps.api, parentId, `Repair: ${text}`, { stage: "repair" }))
  }
  const turns = {
    retries: run.config.agentRetries,
    backoffMs: run.config.agentRetryBackoffMs,
    signal: AbortSignal.any([signal, run.cancellation.signal]),
    onNotice: report,
    onWait: (elapsedMs: number) =>
      report(`a turn still running after ${formatDuration(elapsedMs)}.`),
    attachments: {
      files: run.prompt.files,
      skills: run.prompt.skills,
      agents: run.prompt.agents,
    },
  }
  const driver = new RepairDriver({
    api: deps.api,
    root: run.root,
    parentId,
    brief,
    config: run.config,
    models: run.models,
    turns,
    modelExists: deps.modelExists,
    requiredTargets: run.targets,
    draft: run.draft,
    toolchains: run.toolchains,
    tracking: run.tracking,
    reportStage: repairStageReport(deps, run),
    reportAgent: repairAgentSink(deps, run),
  })
  run.driver = driver
  return { driver, turns }
}

export type { RepairHostDeps }
export { bindRepairDriver, repairStartNotice }

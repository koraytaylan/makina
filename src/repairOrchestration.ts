/** The repair orchestrator's protocol and spawn notice, and the binding of its driver and coordinator loop. */
import type { TaskStageEvent } from "./factoryTypes.ts"
import type { ReadinessModelLookup } from "./feasibilityModels.ts"
import { commandArgument, repairCommandPrefixPattern } from "./patterns.ts"
import { MAKINA_PERMISSIONS, permissionCallName } from "./permissions.ts"
import { repairPacket } from "./promptsRepair.ts"
import { codeModeCallRule, ruleLine } from "./promptsRules.ts"
import { repairStageReport } from "./repairCard.ts"
import { RepairDriver } from "./repairDriver.ts"
import { type AdmittedRun, type CoordinatedRun, checkoutOf } from "./repairRun.ts"
import type { SessionApi } from "./sessions.ts"
import { TASK_ACTION, type TaskOrchestrator, type TaskProgress } from "./taskOrchestratorTypes.ts"
import type { ToolCalling } from "./types.ts"

/** Tell every role which plans the host itself will verify, whatever the reviewer names. */
function requiredTargetsNotice(targets: readonly string[]): string {
  let choice: string
  if (targets.length > 0) {
    choice = `${targets.join(", ")}: the independent review must name every one of these in targets, and the host verifies each of them after an ACCEPT.`
  } else {
    choice =
      "None: no plan was named and no published plan has an unlanded saved run; the review must still name the plans it verified."
  }
  return `# Host-required repair targets\n${choice}`
}

/**
 * The notice the invoking chat's request carries once a repair orchestrator is spawned: the workflow it
 * starts and the repair feedback tool the chat calls, named as its host calls it.
 */
function repairSpawnNotice(child: string | undefined, toolCalling: ToolCalling): string {
  if (toolCalling === "direct") {
    throw new Error(
      "refused: this host has no repair feedback channel, so no repair orchestrator can be spawned here",
    )
  }
  return `A Makina repair orchestrator has been spawned (${child}); it will delegate repairs to an architect and obtain independent read-only validation from another architect. Tell the user that you will update them based on this workflow's verified feedback, then call ${permissionCallName(toolCalling, MAKINA_PERMISSIONS.repairFeedback)} exactly once. Do not investigate, repair, spawn alternative workers, or start implementation yourself. Relay the host-verified outcome and remaining blockers after the tool completes; an orchestrator or worker's unsupported success claim is not acceptance. Explain plainly whether implementation can continue; do not present partial fixes as success or make the user manage checkpoints, saved baselines, or recovery internals.`
}

/**
 * The orchestrator protocol: the raw request first (attachment mention offsets index into it),
 * then the coordination contract, the driver's actual initial stage, the host-required targets
 * notice, and the worker packet for reference; the request appears once.
 */
function repairOrchestration(input: {
  toolCalling: ToolCalling
  original: string
  packet: string
  targetsNotice: string
  initial: TaskProgress
}): string {
  const { toolCalling, original, packet, targetsNotice, initial } = input
  const taskTool = permissionCallName(toolCalling, MAKINA_PERMISSIONS.task)
  return `${original}\n\nYou are the Makina repair orchestrator, reporting to the main chat; own the targeted repair from diagnosis to independently verified closure.
Call ${taskTool}(action="${TASK_ACTION.advance}", instructions="focused direction") to run the next host-authorized stage; stay in this model/tool loop until done=true. Follow the returned stage, never the number of calls: stage="architect" spawns a repair architect, stage="review" spawns a fresh independent read-only review architect; a rejected repair report returns to architect and is NOT an independent review; a repair report or review that is still malformed after its single format correction ends the repair as blocked. Never claim review or resumability from a worker's COMPLETE report.${ruleLine(codeModeCallRule(toolCalling))}
Read every worker report, failed proof, and reviewer finding and use them to guide the next architect pass; never blindly retry or delegate to developers. Architect repair/review passes are bounded by integration_review_iterations.
If the repair is deadlocked or out of control, call ${taskTool}(action="${TASK_ACTION.architect}", instructions="a brief root cause and the required change; the host forwards the failure history itself") to redirect the next architect repair pass; it still requires a fresh independent review architect afterward.
The host owns role spawning, retry budgets, scope boundaries, and acceptance; never edit, run shell commands, call lifecycle recovery directly, spawn native subagents, or claim success yourself.
Only a terminal host result with outcome.ok=true means the targeted plans were repaired; if blocked, relay the concrete evidence and never fabricate completion or weaken requirements.
After done=true, report the verified outcome, changes/commits, actual proofs, review result, and any blockers, then stop without starting implementation.

# Initial stage
${initial.stage}

${targetsNotice}

# Worker repair protocol (reference only; delegate this checklist, do not execute it yourself)
${packet}`
}

/** What binding a repair's orchestration needs from the repair agents: the API, model lookup and tool spelling. */
interface RepairOrchestrationDeps {
  readonly api: SessionApi
  readonly modelExists: ReadinessModelLookup
  readonly toolCalling: ToolCalling
  readonly drivesStages?: true
  readonly onTaskStage?: (event: TaskStageEvent) => void
}

/** Bind this run's host repair driver, its workers parented on `parentId`. */
function bindRepairDriver(
  deps: RepairOrchestrationDeps,
  run: AdmittedRun,
  { parentId, signal }: { parentId: string; signal: AbortSignal },
) {
  const packet = repairPacket({
    root: checkoutOf(run),
    instructions: commandArgument(run.prompt.text, repairCommandPrefixPattern),
    toolCalling: deps.toolCalling,
    drivesStages: deps.drivesStages,
  })
  const notice = requiredTargetsNotice(run.targets)
  // The raw request leads so attachment mention offsets stay valid.
  const brief = `${run.prompt.text ?? ""}\n\n${packet}\n\n${notice}`
  const turns = {
    retries: run.config.agentRetries,
    backoffMs: run.config.agentRetryBackoffMs,
    signal: AbortSignal.any([signal, run.cancellation.signal]),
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
    drivesStages: deps.drivesStages,
    reportStage: repairStageReport(deps, run),
  })
  run.driver = driver
  return { driver, packet, notice, brief, turns }
}

/** Bind this run's host repair driver and the coordinator loop that advances its coordinator. */
function bindRepairOrchestration(
  deps: RepairOrchestrationDeps,
  run: CoordinatedRun,
  { parentId, signal }: { parentId: string; signal: AbortSignal },
): { driver: RepairDriver; task: TaskOrchestrator } {
  const { child } = run
  const { driver, packet, notice, brief, turns } = bindRepairDriver(deps, run, {
    parentId: child,
    signal,
  })
  const task: TaskOrchestrator = {
    api: deps.api,
    id: child,
    parentId,
    slug: "Makina repair",
    brief,
    worktree: checkoutOf(run),
    spawn: run.spawn,
    architectModel: run.models.architect,
    turns,
    toolCalling: deps.toolCalling,
    protocol: repairOrchestration({
      toolCalling: deps.toolCalling,
      original: run.prompt.text ?? "",
      packet,
      targetsNotice: notice,
      initial: driver.initial,
    }),
  }
  return { driver, task }
}

export type { RepairOrchestrationDeps }
export { bindRepairDriver, bindRepairOrchestration, repairOrchestration, repairSpawnNotice }

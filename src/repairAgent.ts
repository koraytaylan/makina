import { loadFactoryConfig } from "./config.ts"
import { settleAll } from "./dispose.ts"
import { draftRepairScope } from "./draftRepair.ts"
import { asRefusal, errorMessage } from "./errorMessage.ts"
import { PARENT_ID_KEY, SESSION_ID_FIELD } from "./externalKeys.ts"
import {
  finishTrackedSession,
  spawnTrackedSession,
  type TrackedSessionDeps,
} from "./factoryRoleSessions.ts"
import type { ReadinessModelLookup } from "./feasibilityModels.ts"
import { commandArgument, repairCommandPrefixPattern } from "./patterns.ts"
import { MAKINA_PERMISSIONS, permissionCallName } from "./permissions.ts"
import type { PlanningRecord } from "./planningTypes.ts"
import { repairPacket } from "./promptsRepair.ts"
import {
  namedRepairPlans,
  RepairDriver,
  type RepairModelRole,
  repairPermissions,
  repairRequiredTargets,
} from "./repairDriver.ts"
import { outcomePhase, recordOutcome, refusedRepairWithRecord, withNote } from "./repairRecord.ts"
import { resolveRoleModels } from "./roleModels.ts"
import { admitSessionPrompt } from "./sessionActivity.ts"
import type { CommandRequest, SessionApi, SpawnOptions } from "./sessions.ts"
import {
  driveTaskOrchestrator,
  TASK_ACTION,
  type TaskOrchestrator,
  TaskOrchestratorFailure,
  type TaskProgress,
} from "./taskOrchestrator.ts"
import type { FactoryConfig, ToolCalling } from "./types.ts"

/** Where a repair records the role sessions it spawns; a stop interrupts the ones still recorded. */
type RepairTracking = Omit<TrackedSessionDeps, "api">

interface RepairRun {
  child?: string
  busy: boolean
  cancellation: AbortController
  root: string
  prompt: CommandRequest["prompt"]
  tracking: RepairTracking
  config?: FactoryConfig
  models?: Record<RepairModelRole, string>
  /** Plans the host verifies after review regardless of reviewer targets, fixed at admission. */
  targets?: string[]
  /** The unapproved planning batch repaired in place of published plans, fixed at admission. */
  draft?: PlanningRecord
  spawn?: SpawnOptions
  driver?: RepairDriver
}

/** A run whose admission settled every input the orchestration loop needs. */
type AdmittedRun = RepairRun & Required<Pick<RepairRun, "config" | "models" | "spawn" | "targets">>

/** Whether admission settled every orchestration input of `run`. */
function admitted(run: RepairRun | undefined): run is AdmittedRun {
  return Boolean(run?.config && run.models && run.spawn && run.targets)
}

const ROLES = ["orchestrator", "architect"] as const satisfies readonly RepairModelRole[]

/** Visible repair orchestrators, with host-owned nested roles and independent acceptance. */
class RepairAgents {
  private readonly runs = new Map<string, RepairRun>()
  private readonly api: SessionApi
  private readonly modelExists: ReadinessModelLookup
  private readonly shutdown = new AbortController()
  private readonly chatTracking: RepairTracking
  private readonly toolCalling: ToolCalling

  /** `chatTracking` records the sessions of repairs a chat command starts; `toolCalling` names their tools. */
  constructor(
    api: SessionApi,
    modelExists: ReadinessModelLookup,
    chatTracking: RepairTracking,
    toolCalling: ToolCalling,
  ) {
    this.api = api
    this.modelExists = modelExists
    this.chatTracking = chatTracking
    this.toolCalling = toolCalling
  }

  /**
   * Spawn the coordinator and return promptly; the parent feedback tool owns its execution lifetime.
   * A run whose feedback is being awaited refuses a duplicate command; a run the main chat never
   * claimed (for example after an interrupted turn) is finished first, so exactly one live
   * coordinator remains and the conversation is never blocked until plugin unload.
   * @throws {Error} When feedback is already being awaited, or the coordinator cannot be admitted.
   */
  async start(root: string, input: CommandRequest): Promise<void> {
    this.shutdown.signal.throwIfAborted()
    const previous = this.runs.get(input.sessionID)
    if (previous?.busy) {
      throw new Error("refused: a repair subagent is already pending in this conversation")
    }
    const run: RepairRun = {
      root,
      prompt: input.prompt,
      busy: false,
      cancellation: new AbortController(),
      tracking: this.chatTracking,
    }
    // Claim the slot before any await so a racing feedback call cannot claim the superseded run.
    this.runs.set(input.sessionID, run)
    try {
      if (previous) {
        await this.cancelRun(input.sessionID, previous)
      }
      run.cancellation.signal.throwIfAborted()
      await this.spawn(input.sessionID, run)
      run.cancellation.signal.throwIfAborted()
      await admitSessionPrompt(this.api, {
        ...input.prompt,
        [SESSION_ID_FIELD]: input.sessionID,
        delivery: input.delivery ?? "steer",
        text: `${input.prompt.text ?? ""}\n\n${repairSpawnNotice(run.child, this.toolCalling)}`,
      })
    } catch (error) {
      throw await this.cleanupFailure(input.sessionID, run, error)
    }
  }

  /**
   * Run one repair for a failed implementation run without the main chat: the
   * coordinator is spawned under `parentId` and driven here exactly as
   * `feedback` drives it, so only host-verified acceptance resolves. `signal`
   * (a stop or unload) cancels the repair.
   * @throws {Error} When a repair is already pending in that conversation, or the repair did not close.
   */
  async repairAutomatically(
    root: string,
    parentId: string,
    instructions: string,
    { signal, tracking }: { readonly signal: AbortSignal; readonly tracking: RepairTracking },
  ): Promise<string> {
    this.shutdown.signal.throwIfAborted()
    if (this.runs.has(parentId)) {
      throw new Error("refused: a repair subagent is already pending in this conversation")
    }
    const run: RepairRun = {
      root,
      prompt: { text: instructions },
      busy: false,
      cancellation: new AbortController(),
      tracking,
    }
    this.runs.set(parentId, run)
    const cancel = (): void => run.cancellation.abort()
    signal.addEventListener("abort", cancel, { once: true })
    try {
      try {
        if (signal.aborted) {
          cancel()
        }
        run.cancellation.signal.throwIfAborted()
        await this.spawn(parentId, run)
      } catch (error) {
        throw await this.cleanupFailure(parentId, run, error)
      }
      return await this.feedback(parentId, signal)
    } finally {
      signal.removeEventListener("abort", cancel)
    }
  }

  private async spawn(parentId: string, run: RepairRun): Promise<void> {
    const config = await loadFactoryConfig(run.root)
    // Review passes run on the architect model; the factory reviewer override does not apply.
    const models = await resolveRoleModels({
      api: this.api,
      sessionId: parentId,
      roles: ROLES,
      overrides: config.models,
      available: (model) => this.modelExists(model, run.root, run.cancellation.signal),
    })
    run.config = config
    run.models = models
    const instructions = commandArgument(run.prompt.text, repairCommandPrefixPattern)
    try {
      const draft = await draftRepairScope(run.root, instructions)
      if (draft && namedRepairPlans(instructions).length > 0) {
        throw new Error(
          asRefusal(
            "repair names both a planning batch and published plans; name one scope per repair",
          ),
        )
      }
      run.draft = draft?.record
      run.targets = draft?.targets ?? (await repairRequiredTargets(run.root, instructions))
    } catch (error) {
      throw await refusedRepairWithRecord(run.root, { request: run.prompt.text }, error)
    }
    run.spawn = {
      [PARENT_ID_KEY]: parentId,
      title: "Repair orchestrator: Makina repair",
      directory: checkoutOf(run),
      model: models.orchestrator,
      permissions: repairPermissions("orchestrator"),
      startedMessage:
        "A repair orchestrator has been spawned; an architect will repair the targeted plans and another architect will independently review them; this conversation will update you based on verified feedback.",
    }
    run.cancellation.signal.throwIfAborted()
    run.child = await spawnTrackedSession(this.runDeps(run), run.spawn)
    if (run.cancellation.signal.aborted) {
      await finishTrackedSession(this.runDeps(run), parentId, run.child)
      run.child = undefined
      run.cancellation.signal.throwIfAborted()
    }
  }

  /** Drive the scoped orchestration loop; only host-verified reviewer acceptance can return success. */
  async feedback(parentId: string, signal: AbortSignal): Promise<string> {
    const run = this.runs.get(parentId)
    const child = run?.child
    if (!(child && admitted(run))) {
      throw new Error("refused: this conversation has no admitted repair subagent")
    }
    if (run.busy) {
      throw new Error("refused: repair feedback is already being awaited")
    }
    run.busy = true
    const { driver, task } = this.orchestration(parentId, run, child, signal)
    let result: Awaited<ReturnType<typeof driveTaskOrchestrator>>
    try {
      result = await driveTaskOrchestrator(task, driver)
    } catch (caught) {
      throw await this.orchestrationFailure(parentId, run, caught)
    }
    // An unconfirmed finish after the host's terminal outcome keeps the orchestrator's real
    // summary and the coordinator set so cancelRun retries the finish; a confirmed finish
    // releases the coordinator so cancelRun never finishes it again.
    if (result.cleanupError === undefined) {
      run.child = undefined
    }
    let late: string
    if (result.cleanupError === undefined) {
      late = ""
    } else {
      late = `\nRepair coordinator failed after the host's terminal outcome: ${errorMessage(result.cleanupError)}`
    }
    const recorded = await recordOutcome(run.root, {
      request: run.prompt.text,
      targets: run.targets,
      phase: outcomePhase(result.outcome.ok),
      detail: result.outcome.detail,
      summary: result.summary,
    })
    if (!result.outcome.ok) {
      throw await this.cleanupFailure(
        parentId,
        run,
        new Error(`${result.outcome.detail}${late}${recorded}`),
      )
    }
    const verified = `${result.outcome.detail}\n${result.summary}${late}${recorded}`
    // Cleanup failure cannot retract a host-verified repair, but it is reported, never swallowed.
    try {
      await this.cancelRun(parentId, run)
    } catch (cleanup) {
      return `${verified}\nRepair session cleanup could not be confirmed: ${errorMessage(cleanup)}`
    }
    return verified
  }

  /** Bind this run's host repair driver and the coordinator loop that advances it. */
  private orchestration(
    parentId: string,
    run: AdmittedRun,
    child: string,
    signal: AbortSignal,
  ): { driver: RepairDriver; task: TaskOrchestrator } {
    const packet = repairPacket({
      root: checkoutOf(run),
      instructions: commandArgument(run.prompt.text, repairCommandPrefixPattern),
      toolCalling: this.toolCalling,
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
      api: this.api,
      root: run.root,
      parentId: child,
      brief,
      config: run.config,
      models: run.models,
      turns,
      modelExists: this.modelExists,
      requiredTargets: run.targets,
      draft: run.draft,
      tracking: run.tracking,
    })
    run.driver = driver
    const task: TaskOrchestrator = {
      api: this.api,
      id: child,
      parentId,
      slug: "Makina repair",
      brief,
      worktree: checkoutOf(run),
      spawn: run.spawn,
      architectModel: run.models.architect,
      turns,
      toolCalling: this.toolCalling,
      protocol: repairOrchestration({
        toolCalling: this.toolCalling,
        original: run.prompt.text ?? "",
        packet,
        targetsNotice: notice,
        initial: driver.initial,
      }),
    }
    return { driver, task }
  }

  /**
   * Clean up a run after a primary failure; the failure stays the reported outcome
   * and any cleanup failure is appended to it rather than replacing it.
   */
  /**
   * Records a thrown orchestrator failure. The orchestrator throws only before the host reached
   * a terminal outcome. A failure whose coordinator finish was confirmed is reported as itself,
   * and the coordinator is released so cancelRun never finishes it twice; only an unconfirmed
   * finish keeps it set for a retry.
   */
  private async orchestrationFailure(
    parentId: string,
    run: RepairRun,
    caught: unknown,
  ): Promise<unknown> {
    const recorded = await recordOutcome(run.root, {
      request: run.prompt.text,
      targets: run.targets,
      phase: "error",
      detail: errorMessage(caught),
    })
    const finished = caught instanceof TaskOrchestratorFailure && caught.coordinatorFinished
    if (finished) {
      run.child = undefined
    }
    let primary = caught
    if (finished) {
      primary = caught.cause
    }
    return this.cleanupFailure(parentId, run, withNote(primary, recorded))
  }

  private async cleanupFailure(parentId: string, run: RepairRun, error: unknown): Promise<unknown> {
    try {
      await this.cancelRun(parentId, run)
      return error
    } catch (cleanup) {
      return new AggregateError(
        [error, cleanup],
        `${errorMessage(error)}\nRepair session cleanup also failed: ${errorMessage(cleanup)}`,
        { cause: error },
      )
    }
  }

  /**
   * Abort one run and finish all its sessions together, retaining transcripts. Only that run's
   * own map entry is released, and always, so a cleanup failure never blocks the conversation
   * from a later repair, and cleaning up a superseded run never discards its replacement.
   * @throws {AggregateError} When any nested worker or the coordinator could not be finished.
   */
  private async cancelRun(parentId: string, run: RepairRun): Promise<void> {
    run.cancellation.abort()
    const { child } = run
    run.child = undefined
    try {
      const cleanup = [run.driver?.dispose()]
      if (child) {
        cleanup.push(finishTrackedSession(this.runDeps(run), parentId, child))
      }
      await settleAll(cleanup, "repair subagent cleanup failed")
    } finally {
      if (this.runs.get(parentId) === run) {
        this.runs.delete(parentId)
      }
    }
  }

  /** The API and tracking one run's coordinator is spawned and finished through. */
  private runDeps(run: RepairRun): TrackedSessionDeps {
    return { api: this.api, ...run.tracking }
  }

  /** Stop coordinators and every nested role on plugin unload, retaining all transcripts. */
  async dispose(): Promise<void> {
    this.shutdown.abort()
    // Each reason is already a cancelRun AggregateError naming its own causes.
    await settleAll(
      [...this.runs].map(([id, run]) => this.cancelRun(id, run)),
      (failed) => `repair subagent cleanup failed for ${failed} run(s)`,
    )
  }
}

/** The checkout repair roles work in: the planning batch's own checkout, else the invoking root. */
function checkoutOf(run: Pick<RepairRun, "root" | "draft">): string {
  return run.draft?.directory ?? run.root
}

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
Call ${taskTool}(action="${TASK_ACTION.advance}", instructions="focused direction") to run the next host-authorized stage; stay in this model/tool loop until done=true. Follow the returned stage, never the number of calls: stage="architect" spawns a repair architect, stage="review" spawns a fresh independent read-only review architect; a rejected repair report returns to architect and is NOT an independent review; a repair report or review that is still malformed after its single format correction ends the repair as blocked. Never claim review or resumability from a worker's COMPLETE report.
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

export { RepairAgents, repairOrchestration, repairSpawnNotice }

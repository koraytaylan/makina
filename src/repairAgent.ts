import type { CommandInvocation } from "@opencode/plugin/promise/command"
import { parseFactoryConfig, readFactoryConfigText } from "./config.ts"
import { errorMessage } from "./errorMessage.ts"
import type { ReadinessModelLookup } from "./feasibility.ts"
import { commandArgument, repairCommandPrefixPattern } from "./patterns.ts"
import { repairPacket } from "./prompts.ts"
import {
  RepairDriver,
  type RepairModelRole,
  repairPermissions,
  repairRequiredTargets,
} from "./repairDriver.ts"
import {
  admitSessionPrompt,
  finishRoleSession,
  type SessionApi,
  type SpawnOptions,
  selectedSessionModel,
  spawnSession,
} from "./sessions.ts"
import {
  driveTaskOrchestrator,
  type TaskOrchestrator,
  TaskOrchestratorFailure,
  type TaskProgress,
} from "./taskOrchestrator.ts"
import type { FactoryConfig } from "./types.ts"

interface RepairRun {
  child?: string
  busy: boolean
  cancellation: AbortController
  root: string
  prompt: CommandInvocation["prompt"]
  /**
   * The raw request (so attachment mention offsets stay valid) followed by `packet` and the
   * host-required repair targets.
   */
  brief: string
  /** The worker repair protocol, sent once per prompt after the raw request. */
  packet: string
  /** The host-required repair targets notice, built once at admission for every role. */
  targetsNotice: string
  config?: FactoryConfig
  models?: Record<RepairModelRole, string>
  /** Plans the host verifies after review regardless of reviewer targets, fixed at admission. */
  targets?: string[]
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
export class RepairAgents {
  private readonly runs = new Map<string, RepairRun>()
  private readonly api: SessionApi
  private readonly modelExists: ReadinessModelLookup
  private readonly shutdown = new AbortController()

  constructor(api: SessionApi, modelExists: ReadinessModelLookup) {
    this.api = api
    this.modelExists = modelExists
  }

  /**
   * Spawn the coordinator and return promptly; the parent feedback tool owns its execution lifetime.
   * A run whose feedback is being awaited refuses a duplicate command; a run the main chat never
   * claimed (for example after an interrupted turn) is finished first, so exactly one live
   * coordinator remains and the conversation is never blocked until plugin unload.
   * @throws {Error} When feedback is already being awaited, or the coordinator cannot be admitted.
   */
  async start(root: string, input: CommandInvocation): Promise<void> {
    this.shutdown.signal.throwIfAborted()
    const previous = this.runs.get(input.sessionID)
    if (previous?.busy)
      throw new Error("refused: a repair subagent is already pending in this conversation")
    const run: RepairRun = {
      root,
      prompt: input.prompt,
      brief: "",
      packet: "",
      targetsNotice: "",
      busy: false,
      cancellation: new AbortController(),
    }
    // Claim the slot before any await so a racing feedback call cannot claim the superseded run.
    this.runs.set(input.sessionID, run)
    try {
      if (previous) await this.cancelRun(input.sessionID, previous)
      run.cancellation.signal.throwIfAborted()
      await this.spawn(input.sessionID, run)
      run.cancellation.signal.throwIfAborted()
      await admitSessionPrompt(this.api, {
        ...input.prompt,
        sessionID: input.sessionID,
        delivery: input.delivery ?? "steer",
        text: `${input.prompt.text ?? ""}\n\nA Makina repair orchestrator has been spawned (${run.child}); it will delegate repairs to an architect and obtain independent read-only validation from another architect. Tell the user that you will update them based on this workflow's verified feedback, then call makina_repair_feedback exactly once. Do not investigate, repair, spawn alternative workers, or start implementation yourself. Relay the host-verified outcome and remaining blockers after the tool completes; an orchestrator or worker's unsupported success claim is not acceptance. Explain plainly whether implementation can continue; do not present partial fixes as success or make the user manage checkpoints, saved baselines, or recovery internals.`,
      })
    } catch (error) {
      throw await this.cleanupFailure(input.sessionID, run, error)
    }
  }

  private async spawn(parentId: string, run: RepairRun): Promise<void> {
    const config = parseFactoryConfig(await readFactoryConfigText(run.root))
    const inherited = ROLES.some((role) => !config.models[role])
      ? await selectedSessionModel(this.api, parentId)
      : ""
    // Review passes run on the architect model; the factory reviewer override does not apply.
    const models = Object.fromEntries(
      ROLES.map((role) => [role, config.models[role] || inherited]),
    ) as Record<RepairModelRole, string>
    await Promise.all(
      ROLES.map(async (role) => {
        if (!(await this.modelExists(models[role], run.root, run.cancellation.signal)))
          throw new Error(
            `refused: ${role} model ${models[role]} is unavailable; fix its override or main-chat selection`,
          )
      }),
    )
    run.config = config
    run.models = models
    const instructions = commandArgument(run.prompt.text, repairCommandPrefixPattern)
    run.targets = await repairRequiredTargets(run.root, instructions)
    run.packet = repairPacket({ root: run.root, instructions })
    run.targetsNotice = requiredTargetsNotice(run.targets)
    run.brief = `${run.prompt.text ?? ""}\n\n${run.packet}\n\n${run.targetsNotice}`
    run.spawn = {
      parentID: parentId,
      title: "Repair orchestrator: Makina repair",
      directory: run.root,
      agent: "build",
      model: models.orchestrator,
      permissions: repairPermissions("orchestrator"),
      startedMessage:
        "A repair orchestrator has been spawned; an architect will repair the targeted plans and another architect will independently review them; this conversation will update you based on verified feedback.",
    }
    run.cancellation.signal.throwIfAborted()
    run.child = await spawnSession(this.api, run.spawn)
    if (run.cancellation.signal.aborted) {
      await finishRoleSession(this.api, parentId, run.child)
      run.child = undefined
      run.cancellation.signal.throwIfAborted()
    }
  }

  /** Drive the scoped orchestration loop; only host-verified reviewer acceptance can return success. */
  async feedback(parentId: string, signal: AbortSignal): Promise<string> {
    const run = this.runs.get(parentId)
    const child = run?.child
    if (!(child && admitted(run)))
      throw new Error("refused: this conversation has no admitted repair subagent")
    if (run.busy) throw new Error("refused: repair feedback is already being awaited")
    run.busy = true
    const { driver, task } = this.orchestration(parentId, run, child, signal)
    let result: Awaited<ReturnType<typeof driveTaskOrchestrator>>
    let late = ""
    try {
      result = await driveTaskOrchestrator(task, driver)
      // An unconfirmed finish after the host's terminal outcome keeps the orchestrator's real
      // summary and the coordinator set so cancelRun retries the finish; a confirmed finish
      // releases the coordinator so cancelRun never finishes it again.
      if (result.cleanupError !== undefined)
        late = `\nRepair coordinator failed after the host's terminal outcome: ${errorMessage(result.cleanupError)}`
      else run.child = undefined
    } catch (caught) {
      // A driver failure whose coordinator finish was confirmed is reported as itself, and
      // the coordinator is released so cancelRun never finishes it twice; only an
      // unconfirmed finish keeps it set for cancelRun to retry.
      const finished = caught instanceof TaskOrchestratorFailure && caught.coordinatorFinished
      const error = finished ? caught.cause : caught
      if (finished) run.child = undefined
      const terminal = driver.verifiedOutcome
      if (!terminal) throw await this.cleanupFailure(parentId, run, error)
      // A driver failure after the host's terminal outcome can neither retract nor replace
      // that outcome; no orchestrator summary exists, so the failure is reported alongside it.
      result = { outcome: terminal, summary: "Orchestrator summary unavailable." }
      late = `\nRepair coordinator failed after the host's terminal outcome: ${errorMessage(error)}`
    }
    if (!result.outcome.ok)
      throw await this.cleanupFailure(parentId, run, new Error(`${result.outcome.detail}${late}`))
    const verified = `${result.outcome.detail}\n${result.summary}${late}`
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
      brief: run.brief,
      config: run.config,
      models: run.models,
      turns,
      modelExists: this.modelExists,
      requiredTargets: run.targets,
    })
    run.driver = driver
    const task: TaskOrchestrator = {
      api: this.api,
      id: child,
      parentId,
      slug: "Makina repair",
      brief: run.brief,
      worktree: run.root,
      spawn: run.spawn,
      architectModel: run.models.architect,
      turns,
      protocol: repairOrchestration(
        run.prompt.text ?? "",
        run.packet,
        run.targetsNotice,
        driver.initial,
      ),
    }
    return { driver, task }
  }

  /**
   * Clean up a run after a primary failure; the failure stays the reported outcome
   * and any cleanup failure is appended to it rather than replacing it.
   */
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
    const child = run.child
    run.child = undefined
    try {
      const results = await Promise.allSettled([
        run.driver?.dispose(),
        child ? finishRoleSession(this.api, parentId, child) : undefined,
      ])
      const failures = results.flatMap((result) =>
        result.status === "rejected" ? [result.reason] : [],
      )
      if (failures.length)
        throw new AggregateError(
          failures,
          `repair subagent cleanup failed: ${failures.map(errorMessage).join("; ")}`,
        )
    } finally {
      if (this.runs.get(parentId) === run) this.runs.delete(parentId)
    }
  }

  /** Stop coordinators and every nested role on plugin unload, retaining all transcripts. */
  async dispose(): Promise<void> {
    this.shutdown.abort()
    const results = await Promise.allSettled(
      [...this.runs].map(([id, run]) => this.cancelRun(id, run)),
    )
    const reasons = results.flatMap((result) =>
      result.status === "rejected" ? [result.reason] : [],
    )
    // Each reason is already a cancelRun AggregateError naming its own causes.
    if (reasons.length)
      throw new AggregateError(
        reasons,
        `repair subagent cleanup failed for ${reasons.length} run(s): ${reasons.map(errorMessage).join("; ")}`,
      )
  }
}

/** Tell every role which plans the host itself will verify, whatever the reviewer names. */
function requiredTargetsNotice(targets: readonly string[]): string {
  return `# Host-required repair targets\n${
    targets.length
      ? `${targets.join(", ")}: the independent review must name every one of these in targets, and the host verifies each of them after an ACCEPT.`
      : "None: no plan was named and no published plan has an unlanded saved run; the review must still name the plans it verified."
  }`
}

/**
 * The orchestrator protocol: the raw request first (attachment mention offsets index into it),
 * then the coordination contract, the driver's actual initial stage, the host-required targets
 * notice, and the worker packet for reference; the request appears once.
 */
function repairOrchestration(
  original: string,
  packet: string,
  targetsNotice: string,
  initial: TaskProgress,
): string {
  return `${original}\n\nYou are the Makina repair orchestrator, reporting to the main chat; own the targeted repair from diagnosis to independently verified closure.
Call makina_task(action="advance", instructions="focused direction") to run the next host-authorized stage; stay in this model/tool loop until done=true. Follow the returned stage, never the number of calls: stage="architect" spawns a repair architect, stage="review" spawns a fresh independent read-only review architect; a rejected repair report returns to architect and is NOT an independent review; a repair report or review that is still malformed after its single format correction ends the repair as blocked. Never claim review or resumability from a worker's COMPLETE report.
Read every worker report, failed proof, and reviewer finding and use them to guide the next architect pass; never blindly retry or delegate to developers. Architect repair/review passes are bounded by integration_review_iterations.
If the repair is deadlocked or out of control, call makina_task(action="architect", instructions="root cause, failed approaches, and what must change") to redirect the next architect repair pass; it still requires a fresh independent review architect afterward.
The host owns role spawning, retry budgets, scope boundaries, and acceptance; never edit, run shell commands, call lifecycle recovery directly, spawn native subagents, or claim success yourself.
Only a terminal host result with outcome.ok=true means the targeted plans were repaired; if blocked, relay the concrete evidence and never fabricate completion or weaken requirements.
After done=true, report the verified outcome, changes/commits, actual proofs, review result, and any blockers, then stop without starting implementation.

# Initial stage
${initial.stage}

${targetsNotice}

# Worker repair protocol (reference only; delegate this checklist, do not execute it yourself)
${packet}`
}

/** Repairs a chat or a failed run starts: admission, their coordinator or host-driven stages, failure recording and run cleanup. */

import { settleAll } from "./dispose.ts"
import { errorMessage } from "./errorMessage.ts"
import { SESSION_ID_FIELD } from "./externalKeys.ts"
import { finishTrackedSession } from "./factoryRoleSessions.ts"
import { admitRepairRun } from "./repairAdmission.ts"
import { repairStageReport, reportedRepairDrive } from "./repairCard.ts"
import {
  bindRepairDriver,
  bindRepairOrchestration,
  type RepairOrchestrationDeps,
  repairSpawnNotice,
} from "./repairOrchestration.ts"
import { NEEDS_ANSWERS_PHASE, outcomePhase, recordOutcome, withNote } from "./repairRecord.ts"
import {
  type AdmittedRun,
  admitted,
  coordinated,
  type RepairRun,
  type RepairTracking,
  repairRunDeps,
} from "./repairRun.ts"
import { admitSessionPrompt } from "./sessionActivity.ts"
import type { CommandRequest } from "./sessions.ts"
import {
  driveTaskOrchestrator,
  type TaskDriveResult,
  TaskOrchestratorFailure,
} from "./taskOrchestrator.ts"
import { driveHostStages } from "./taskStages.ts"

/** Repairs under a visible orchestrator or the host's own stage drive, with host-owned nested roles and independent acceptance. */
class RepairAgents {
  private readonly runs = new Map<string, RepairRun>()
  /** The API, model lookup and tool spelling every run is admitted and orchestrated through. */
  private readonly deps: RepairOrchestrationDeps
  private readonly shutdown = new AbortController()
  private readonly chatTracking: RepairTracking

  /** `chatTracking` records the sessions of repairs a chat command starts. */
  constructor(deps: RepairOrchestrationDeps, chatTracking: RepairTracking) {
    this.deps = deps
    this.chatTracking = chatTracking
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
      await admitRepairRun(this.deps, input.sessionID, run)
      run.cancellation.signal.throwIfAborted()
      await admitSessionPrompt(this.deps.api, {
        ...input.prompt,
        [SESSION_ID_FIELD]: input.sessionID,
        delivery: input.delivery ?? "steer",
        text: `${input.prompt.text ?? ""}\n\n${repairSpawnNotice(run.child, this.deps.toolCalling)}`,
      })
    } catch (error) {
      throw await this.cleanupFailure(input.sessionID, run, error)
    }
  }

  /**
   * Run one repair for a failed implementation run without the main chat: any
   * coordinator is spawned under `parentId` and driven here exactly as
   * `feedback` drives it, so only host-verified acceptance resolves. `signal`
   * (a stop or unload) cancels the repair. Its sessions record into `tracking`,
   * by default the tracking of the repairs a chat starts. `scope` names the plans to repair,
   * so the request is never read for them; without it the request's own words name them.
   * @throws {Error} When a repair is already pending in that conversation, or the repair did not close.
   */
  async repairAutomatically(
    root: string,
    parentId: string,
    instructions: string,
    {
      signal,
      tracking = this.chatTracking,
      scope,
    }: {
      readonly signal: AbortSignal
      readonly tracking?: RepairTracking
      readonly scope?: readonly string[]
    },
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
      scope,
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
        await admitRepairRun(this.deps, parentId, run)
      } catch (error) {
        throw await this.cleanupFailure(parentId, run, error)
      }
      return await this.feedback(parentId, signal)
    } finally {
      signal.removeEventListener("abort", cancel)
    }
  }

  /** Whether a repair is pending in the conversation, which refuses another one there. */
  isPending(parentId: string): boolean {
    return this.runs.has(parentId)
  }

  /** Drive the repair's stages; only host-verified reviewer acceptance can return success. */
  async feedback(parentId: string, signal: AbortSignal): Promise<string> {
    const run = this.runs.get(parentId)
    if (!(admitted(run) && (this.deps.drivesStages || coordinated(run)))) {
      throw new Error("refused: this conversation has no admitted repair subagent")
    }
    if (run.busy) {
      throw new Error("refused: repair feedback is already being awaited")
    }
    run.busy = true
    let result: TaskDriveResult
    try {
      result = await this.driveStages(parentId, run, signal)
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
    let phase = outcomePhase(result.outcome.ok)
    if (result.outcome.questions) {
      phase = NEEDS_ANSWERS_PHASE
    }
    const recorded = await recordOutcome(run.root, {
      request: run.prompt.text,
      targets: run.targets,
      phase,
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
    const report = [result.outcome.detail, result.summary].filter(Boolean).join("\n")
    const verified = `${report}${late}${recorded}`
    // Cleanup failure cannot retract a host-verified repair, but it is reported, never swallowed.
    try {
      await this.cancelRun(parentId, run)
    } catch (cleanup) {
      return `${verified}\nRepair session cleanup could not be confirmed: ${errorMessage(cleanup)}`
    }
    return verified
  }

  /** Advance the run's driver to its terminal outcome through its coordinator, or else the host's own loop. */
  private driveStages(
    parentId: string,
    run: AdmittedRun,
    signal: AbortSignal,
  ): Promise<TaskDriveResult> {
    if (coordinated(run)) {
      const { driver, task } = bindRepairOrchestration(this.deps, run, { parentId, signal })
      return driveTaskOrchestrator(task, driver)
    }
    const { driver, turns } = bindRepairDriver(this.deps, run, { parentId, signal })
    return reportedRepairDrive(
      driveHostStages(driver, turns.signal),
      repairStageReport(this.deps, run),
    )
  }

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
    const { child } = run
    run.child = undefined
    try {
      const cleanup = [run.driver?.dispose()]
      if (child) {
        cleanup.push(finishTrackedSession(repairRunDeps(this.deps.api, run), parentId, child))
      }
      await settleAll(cleanup, "repair subagent cleanup failed")
    } finally {
      if (this.runs.get(parentId) === run) {
        this.runs.delete(parentId)
      }
    }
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

export { RepairAgents }

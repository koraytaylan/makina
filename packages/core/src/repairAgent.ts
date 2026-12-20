/** Repairs a chat or a failed run starts: admission, the host's stage drive, failure recording and run cleanup. */

import { aggregateFailures, settleAll } from "./dispose.ts"
import { errorMessage } from "./errorMessage.ts"
import { SESSION_ID_FIELD } from "./externalKeys.ts"
import { holdGateSlotLimit } from "./gateSlots.ts"
import { ignoreRejection } from "./noop.ts"
import { admitRepairRun } from "./repairAdmission.ts"
import { bindRepairDriver, type RepairHostDeps, repairStartNotice } from "./repairBinding.ts"
import { repairStageReport, reportedRepairDrive, reportRepairTerminal } from "./repairCard.ts"
import { RepairNeedsAnswersError } from "./repairNeedsAnswersError.ts"
import { NEEDS_ANSWERS_PHASE, outcomePhase, recordOutcome, withNote } from "./repairRecord.ts"
import { admitted, type RepairRun, type RepairTracking } from "./repairRun.ts"
import { forEachSequentially } from "./sequential.ts"
import { admitSessionPrompt, roleMilestone } from "./sessionActivity.ts"
import type { CommandRequest } from "./sessions.ts"
import type { TaskDriveResult } from "./taskDriveTypes.ts"
import { driveHostStages } from "./taskStages.ts"

interface DirectRepairOptions {
  readonly signal: AbortSignal
  readonly tracking?: RepairTracking
  readonly scope?: readonly string[]
}

/** Repairs the host drives itself, with host-owned roles and independent acceptance. */
class RepairAgents {
  private readonly runs = new Map<string, RepairRun>()
  /** The API, model lookup and tool spelling every run is admitted and driven through. */
  private readonly deps: RepairHostDeps
  private readonly shutdown = new AbortController()
  private readonly chatTracking: RepairTracking

  /** `chatTracking` records the sessions of repairs a chat command starts. */
  constructor(deps: RepairHostDeps, chatTracking: RepairTracking) {
    this.deps = deps
    this.chatTracking = chatTracking
  }

  /**
   * Admit the repair and return promptly; the parent feedback tool owns its execution lifetime.
   * A run whose feedback is being awaited refuses a duplicate command; a run the main chat never
   * claimed (for example after an interrupted turn) is cancelled first, so exactly one repair
   * remains and the conversation is never blocked until plugin unload.
   * @throws {Error} When feedback is already being awaited, or the repair cannot be admitted.
   */
  async start(root: string, input: CommandRequest): Promise<void> {
    this.shutdown.signal.throwIfAborted()
    const previous = this.runs.get(input.sessionID)
    if (previous?.busy) {
      throw new Error("refused: a repair is already pending in this conversation")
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
    run.whenStopped = this.stopRun(input.sessionID, run)
    try {
      if (previous) {
        await this.cancelRun(input.sessionID, previous)
      }
      run.cancellation.signal.throwIfAborted()
      const scope = await admitRepairRun(this.deps, input.sessionID, run)
      run.cancellation.signal.throwIfAborted()
      await admitSessionPrompt(this.deps.api, {
        ...input.prompt,
        [SESSION_ID_FIELD]: input.sessionID,
        delivery: input.delivery ?? "steer",
        text: `${input.prompt.text ?? ""}\n\nRepair targets: ${scope}.\n${repairStartNotice(this.deps.toolCalling)}`,
      })
    } catch (error) {
      if (!run.cancellation.signal.aborted) {
        reportRepairTerminal(this.deps, run, "failed", errorMessage(error))
      }
      throw await this.cleanupFailure(input.sessionID, run, error)
    }
  }

  /**
   * Run one repair for a failed implementation run without the main chat: its
   * workers are spawned under `parentId` and driven here exactly as
   * `feedback` drives them, so only host-verified acceptance resolves. `signal`
   * (a stop or unload) cancels the repair. Its sessions record into `tracking`,
   * by default the tracking of the repairs a chat starts. `scope` names the plans to repair,
   * so the request is never read for them; without it the request's own words name them.
   * @throws {Error} When a repair is already pending in that conversation, or the repair did not
   *   close; a repair that a failed stage ended carries that stage's error as its `cause`.
   */
  async repairAutomatically(
    root: string,
    parentId: string,
    instructions: string,
    options: DirectRepairOptions,
  ): Promise<string> {
    await this.admitDirect(root, parentId, instructions, options)
    return this.feedback(parentId, options.signal)
  }

  /** Claim the conversation and pin the targets once. The caller must drive feedback after admission. */
  async admitDirect(
    root: string,
    parentId: string,
    instructions: string,
    { signal, tracking = this.chatTracking, scope }: DirectRepairOptions,
  ): Promise<string> {
    this.shutdown.signal.throwIfAborted()
    if (this.isPending(parentId)) {
      throw new Error("refused: a repair is already pending in this conversation")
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
    run.whenStopped = this.stopRun(parentId, run)
    const cancel = (): void => run.cancellation.abort()
    signal.addEventListener("abort", cancel, { once: true })
    try {
      if (signal.aborted) {
        cancel()
      }
      run.cancellation.signal.throwIfAborted()
      return await admitRepairRun(this.deps, parentId, run)
    } catch (error) {
      if (!run.cancellation.signal.aborted) {
        reportRepairTerminal(this.deps, run, "failed", errorMessage(error))
      }
      throw await this.cleanupFailure(parentId, run, error)
    } finally {
      signal.removeEventListener("abort", cancel)
    }
  }

  /** Whether a repair is pending in the conversation, which refuses another one there. */
  isPending(parentId: string): boolean {
    return this.runs.has(parentId)
  }

  /**
   * Whether `sessionId` is a live worker of a pending repair. Its recovery through the repair tool
   * is then the repair's own, under the rule the host applies after the pass.
   */
  isRepairWorker(sessionId: string): boolean {
    return [...this.runs.values()].some((run) => run.driver?.holdsWorker(sessionId) === true)
  }

  /** Drive the repair's stages; only host-verified reviewer acceptance can return success. */
  async feedback(parentId: string, signal: AbortSignal): Promise<string> {
    const run = this.runs.get(parentId)
    if (!admitted(run)) {
      throw new Error("refused: this conversation has no admitted repair")
    }
    if (run.busy) {
      throw new Error("refused: repair feedback is already being awaited")
    }
    run.busy = true
    using _repairLimit = holdGateSlotLimit(run.config.gateSlots)
    let result: TaskDriveResult
    try {
      const { driver, turns } = bindRepairDriver(this.deps, run, { parentId, signal })
      result = await reportedRepairDrive(
        driveHostStages(driver, turns.signal),
        repairStageReport(this.deps, run),
        () => {
          run.cardSettled = true
        },
      )
    } catch (caught) {
      const recorded = await recordOutcome(run.root, {
        request: run.prompt.text,
        targets: run.targets,
        phase: "error",
        detail: errorMessage(caught),
      })
      throw await this.cleanupFailure(parentId, run, withNote(caught, recorded))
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
    })
    if (!result.outcome.ok) {
      const message = `${result.outcome.detail}${recorded}`
      let terminalError = new Error(message, { cause: run.driver?.endedOn })
      if (result.outcome.questions && result.outcome.questions.length > 0) {
        terminalError = new RepairNeedsAnswersError(message, result.outcome.questions, {
          cause: run.driver?.endedOn,
        })
      }
      throw await this.cleanupFailure(parentId, run, terminalError)
    }
    const verified = `${result.outcome.detail}${recorded}`
    // Cleanup failure cannot retract a host-verified repair, but it is reported, never swallowed.
    try {
      await this.cancelRun(parentId, run)
    } catch (cleanup) {
      return `${verified}\nRepair session cleanup could not be confirmed: ${errorMessage(cleanup)}`
    }
    return verified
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
   * What a person's stop of `run` does: abort it for that reason, then cancel it as any other stop
   * does, so a repair no conversation is awaiting is finished and releases its plans too, and tell
   * the conversation, since it may be awaiting nothing.
   */
  private stopRun(parentId: string, run: RepairRun): (reason: string) => void {
    return (reason) => {
      run.cancellation.abort(new Error(reason))
      ignoreRejection(
        roleMilestone(this.deps.api, parentId, `Repair stopped: ${reason}.`, { stage: "repair" }),
      )
      this.cancelRun(parentId, run, `repair stopped: ${reason}`).catch((error: unknown) => {
        ignoreRejection(
          roleMilestone(
            this.deps.api,
            parentId,
            `Repair session cleanup could not be confirmed: ${errorMessage(error)}`,
            { stage: "repair" },
          ),
        )
      })
    }
  }

  /**
   * Abort one run, finish all its worker sessions (retaining transcripts) and release its hold on
   * the plans, in that order. Only that run's own map entry is released, and always, so a cleanup
   * failure never blocks the conversation from a later repair, and cleaning up a superseded run
   * never discards its replacement.
   * @throws {Error} The failure when one step failed, or an AggregateError of both, after every step ran.
   */
  private async cancelRun(
    parentId: string,
    run: RepairRun,
    detail = "repair stopped",
  ): Promise<void> {
    run.cancellation.abort()
    reportRepairTerminal(this.deps, run, "stopped", detail)
    const failures: unknown[] = []
    await forEachSequentially(
      [() => run.driver?.dispose(), () => run.hold?.release()],
      async (step) => {
        try {
          await step()
        } catch (error) {
          failures.push(error)
        }
      },
    )
    if (this.runs.get(parentId) === run) {
      this.runs.delete(parentId)
    }
    if (failures.length === 1) {
      throw failures[0]
    }
    const failure = aggregateFailures(failures, "repair cleanup failed")
    if (failure) {
      throw failure
    }
  }

  /** Stop every repair and its roles on plugin unload, retaining all transcripts. */
  async dispose(): Promise<void> {
    this.shutdown.abort()
    // Each reason is already a cancelRun AggregateError naming its own causes.
    await settleAll(
      [...this.runs].map(([id, run]) => this.cancelRun(id, run)),
      (failed) => `repair cleanup failed for ${failed} run(s)`,
    )
  }
}

export { RepairAgents }

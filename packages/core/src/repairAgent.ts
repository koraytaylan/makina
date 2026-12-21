/** Repairs a chat or a failed run starts: admission, the host's stage drive, failure recording and run cleanup. */

import { settleAll } from "./dispose.ts"
import { SESSION_ID_FIELD } from "./externalKeys.ts"
import { holdGateSlotLimit } from "./gateSlots.ts"
import type { Operation } from "./operation.ts"
import { admitRepairRun } from "./repairAdmission.ts"
import { bindRepairDriver, type RepairHostDeps, repairStartNotice } from "./repairBinding.ts"
import { repairStageReport, reportedRepairDrive } from "./repairCard.ts"
import { interruptedRepairOutcome, startRepairOperation } from "./repairOperation.ts"
import { admitted, type RepairRun, type RepairTracking } from "./repairRun.ts"
import {
  admittingRepair,
  cancelRepairRun,
  endedDrive,
  failedDrive,
  personStopOf,
  type RepairSlot,
} from "./repairRunEnd.ts"
import { admitSessionPrompt } from "./sessionActivity.ts"
import type { CommandRequest } from "./sessions.ts"
import type { TaskDriveResult } from "./taskDriveTypes.ts"
import { driveHostStages } from "./taskStages.ts"

interface DirectRepairOptions {
  readonly signal: AbortSignal
  readonly tracking?: RepairTracking
  readonly scope?: readonly string[]
  /** The operation its supervisor shows it on; one of its own otherwise. */
  readonly operation?: Operation
}

/** What a repair waiting for its chat says it waits for. */
const WAITS_FOR_CHAT_NOTE = "Waiting for this chat to take the repair."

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
    run.whenStopped = personStopOf(this.slot(input.sessionID, run))
    await admittingRepair(this.slot(input.sessionID, run), async () => {
      if (previous) {
        await cancelRepairRun(this.slot(input.sessionID, previous))
        await previous.operation?.settle()
      }
      await startRepairOperation(run)
      run.cancellation.signal.throwIfAborted()
      const scope = await admitRepairRun(this.deps, input.sessionID, run)
      run.cancellation.signal.throwIfAborted()
      run.operation?.doing({ state: "chat", note: WAITS_FOR_CHAT_NOTE })
      await admitSessionPrompt(this.deps.api, {
        ...input.prompt,
        [SESSION_ID_FIELD]: input.sessionID,
        delivery: input.delivery ?? "steer",
        text: `${input.prompt.text ?? ""}\n\nRepair targets: ${scope}.\n${repairStartNotice(this.deps.toolCalling)}`,
      })
    })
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
    { signal, tracking = this.chatTracking, scope, operation }: DirectRepairOptions,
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
      // A supervisor's operation outlives this attempt, so the attempt never ends it.
      ...(operation && { operation: { ...operation, settle: () => Promise.resolve() } }),
    }
    this.runs.set(parentId, run)
    run.whenStopped = personStopOf(this.slot(parentId, run))
    const cancel = (): void => run.cancellation.abort()
    signal.addEventListener("abort", cancel, { once: true })
    try {
      if (signal.aborted) {
        cancel()
      }
      return await admittingRepair(this.slot(parentId, run), async () => {
        await startRepairOperation(run)
        run.cancellation.signal.throwIfAborted()
        return await admitRepairRun(this.deps, parentId, run)
      })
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
    run.operation?.doing({ state: "working" })
    using _repairLimit = holdGateSlotLimit(run.config.gateSlots)
    let result: TaskDriveResult
    const slot = this.slot(parentId, run)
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
      throw await failedDrive(slot, caught, signal)
    }
    return await endedDrive(slot, result)
  }

  private slot(parentId: string, run: RepairRun): RepairSlot {
    return { slots: { runs: this.runs, deps: this.deps }, parentId, run }
  }

  /** Stop every repair and its roles on plugin unload, retaining all transcripts. */
  async dispose(): Promise<void> {
    this.shutdown.abort()
    // Said before the cleanup: the process may not live to see an interrupted repair unwind.
    await Promise.all(
      [...this.runs.values()].map(async (run) => {
        if (run.scope === undefined && !run.stoppedByPerson) {
          await run.operation?.settle(await interruptedRepairOutcome(run))
        }
      }),
    )
    // Each reason is already a cancelRun AggregateError naming its own causes.
    await settleAll(
      [...this.runs].map(([id, run]) => cancelRepairRun(this.slot(id, run))),
      (failed) => `repair cleanup failed for ${failed} run(s)`,
    )
  }
}

export { RepairAgents }

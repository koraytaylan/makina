/** Host-managed planning: the planning host's command entry, its session ownership and the dispatch of planning actions. */
import { errorMessage } from "./errorMessage.ts"
import type { TrackedSessionDeps } from "./factoryRoleSessions.ts"
import type { ReadinessModelLookup } from "./feasibilityModels.ts"
import { runItemReading } from "./itemReading.ts"
import type { ItemReadingOutcome, ItemReadingRequest } from "./itemReadingTypes.ts"
import { ignoreRejection } from "./noop.ts"
import { author } from "./planningAuthor.ts"
import { boundAction } from "./planningBound.ts"
import { type DirectPlanningRequest, runDirectPlanning } from "./planningDirect.ts"
import type { DirectPlanningOutcome } from "./planningDirectEnding.ts"
import { discover, operation } from "./planningDiscover.ts"
import type { PlanningClose } from "./planningOperation.ts"
import { planningAttachments } from "./planningPrompts.ts"
import {
  type AnnouncedStep,
  closeView,
  forgetRun,
  HALTED_PLANNING,
  type PlanningOwner,
  type PlanningState,
  planningRegistry,
  showAuthoring,
  showWaitingForChat,
  viewFor,
} from "./planningState.ts"
import type { PlanningRun } from "./planningTypes.ts"
import { createKeyedSerializer } from "./sequential.ts"
import { roleMilestone } from "./sessionActivity.ts"
import { type PromptAttachments, type SessionApi, sessionCheckoutRoot } from "./sessions.ts"
import type { ToolCalling } from "./types.ts"

/** The `makina_plan` actions, in schema order; the single source for the tool schema and dispatch. */
const PLANNING_ACTIONS = ["discover", "author", "packet", "retire", "checkpoint", "direct"] as const

/** One `makina_plan` action the tool schema accepts. */
type PlanningAction = (typeof PLANNING_ACTIONS)[number]

/** How a host builds a Planning: how it names the core tools, and where its sessions are tracked. */
interface PlanningOptions {
  readonly toolCalling: ToolCalling
  readonly tracking?: Omit<TrackedSessionDeps, "api">
}
/** Host-managed planning lifecycle; the invoking chat remains the only orchestrator. */
class Planning implements PlanningOwner {
  private readonly state: PlanningState

  constructor(
    api: SessionApi,
    modelExists: ReadinessModelLookup,
    log: (message: string) => void,
    options: PlanningOptions,
  ) {
    this.state = {
      owner: this,
      api,
      modelExists,
      log,
      toolCalling: options.toolCalling,
      tracking: options.tracking ?? {},
      runs: new Map(),
      views: new Map(),
      halted: new Set(),
      bindings: new Map(),
      // Per-repository commit chains (keyed by the shared Git common directory): commits
      // serialize per repository so concurrent workers never race on the planning
      // worktree's index or on shared refs.
      commits: createKeyedSerializer(),
      lifetime: new AbortController(),
      requests: new Map(),
    }
  }

  /** A new explicit command replaces only an idle decomposition, never active work or its branch. */
  begin(sessionId: string, attachments?: PromptAttachments): void {
    this.state.lifetime.signal.throwIfAborted()
    const owner = planningRegistry().owners.get(sessionId)
    if (owner && owner !== this) {
      owner.begin(sessionId, attachments)
      return
    }
    if (this.state.runs.get(sessionId)?.operation) {
      throw new Error("planning is already active in this conversation")
    }
    ignoreRejection(forgetRun(this.state, sessionId))
    const announced = this.state.views.get(sessionId)
    if (announced) {
      ignoreRejection(closeView(this.state, sessionId, announced))
    }
    this.state.halted.delete(sessionId)
    this.state.requests.set(sessionId, planningAttachments(attachments))
    planningRegistry().owners.set(sessionId, this)
  }

  /**
   * Put a planning this conversation was just asked for on screen, before its chat reaches the
   * discovery. It replaces an announced one; a conversation that holds a run keeps its own.
   */
  async announce(sessionId: string, objective: string, kind: AnnouncedStep): Promise<void> {
    this.state.lifetime.signal.throwIfAborted()
    const owner = planningRegistry().owners.get(sessionId)
    if (owner && owner !== this) {
      await owner.announce(sessionId, objective, kind)
      return
    }
    this.state.halted.delete(sessionId)
    if (this.state.runs.has(sessionId)) {
      return
    }
    const prior = this.state.views.get(sessionId)
    if (prior) {
      await closeView(this.state, sessionId, prior)
    }
    // A location outside a repository has no view; the planning itself refuses it with its cause.
    let root: string
    try {
      root = await sessionCheckoutRoot(this.state.api, sessionId, this.state.lifetime.signal)
    } catch (error) {
      this.state.log(`the planning was not put on screen: ${errorMessage(error)}`)
      return
    }
    await viewFor(this.state, sessionId, { root, objective, step: { kind } })
  }

  /**
   * Release a command's request after it failed to start once begin replaced it (the
   * plan-author handoff or its session prompt admission rejected): only an idle
   * registration with no run is dropped, so retained discovery, active work and other
   * instances' sessions are never affected. With `cause`, the announced planning stays on
   * screen as failed.
   */
  abandon(sessionId: string, cause?: string): void {
    const owner = planningRegistry().owners.get(sessionId)
    if (owner && owner !== this) {
      owner.abandon(sessionId, cause)
      return
    }
    if (this.state.runs.has(sessionId)) {
      return
    }
    const announced = this.state.views.get(sessionId)
    if (announced) {
      let close: PlanningClose | undefined
      if (cause !== undefined) {
        close = { kind: "failed", cause }
      }
      ignoreRejection(closeView(this.state, sessionId, announced, close))
    }
    this.state.requests.delete(sessionId)
    if (owner === this) {
      planningRegistry().owners.delete(sessionId)
    }
  }
  /**
   * Start host-driven planning for a conversation and return its settlement, which never rejects
   * and resolves with how the planning ended once its report reached the conversation.
   * @throws {Error} At once, before any work, when this conversation already plans or the planner unloaded.
   */
  planDirectly(request: DirectPlanningRequest): Promise<DirectPlanningOutcome> {
    this.state.lifetime.signal.throwIfAborted()
    const { sessionId } = request
    const owner = planningRegistry().owners.get(sessionId)
    if ((owner && owner !== this) || this.state.runs.has(sessionId)) {
      throw new Error("refused: planning is already active in this conversation")
    }
    if (this.state.halted.has(sessionId)) {
      throw new Error(`refused: ${HALTED_PLANNING}`)
    }
    return runDirectPlanning(this.state, request)
  }
  /**
   * Read a tracker item for a conversation and return how the reading ended, which never rejects:
   * a ready reading leaves the item's one plan on a validated planning branch, any other ending
   * leaves nothing. The conversation is free again once it settles.
   * @throws {Error} At once, before any work, when this conversation already plans or the planner unloaded.
   */
  readItem(request: ItemReadingRequest): Promise<ItemReadingOutcome> {
    this.state.lifetime.signal.throwIfAborted()
    const { sessionId } = request
    const owner = planningRegistry().owners.get(sessionId)
    if ((owner && owner !== this) || this.state.runs.has(sessionId)) {
      throw new Error("refused: planning is already active in this conversation")
    }
    return runItemReading(this.state, request)
  }
  /** Execute only main-chat discovery/authoring or the bound architect's packet/retire/checkpoint operation. */
  async execute(sessionId: string, raw: unknown, signal: AbortSignal): Promise<unknown> {
    this.state.lifetime.signal.throwIfAborted()
    const owner = planningRegistry().owners.get(sessionId)
    if (owner && owner !== this) {
      return await owner.execute(sessionId, raw, signal)
    }
    const input = raw as {
      action?: string
      objective?: string
      slug?: string
      plans?: unknown
      file?: string
      instructions?: string
    }
    const binding = this.state.bindings.get(sessionId)
    if (binding) {
      return await boundAction(this.state, { parent: sessionId, binding, input, signal })
    }
    try {
      if (this.state.halted.has(sessionId)) {
        throw new Error(HALTED_PLANNING)
      }
      if (input.action === ("discover" satisfies PlanningAction)) {
        return await discover(this.state, sessionId, { objective: input.objective ?? "", signal })
      }
      if (input.action === ("author" satisfies PlanningAction)) {
        // Awaited inside the try so author rejections publish the host failure milestone.
        return await this.authorFromChat(sessionId, input, signal)
      }
      throw new Error("planning action is not authorized for this session")
    } catch (error) {
      if (
        !signal.aborted &&
        (input.action === ("discover" satisfies PlanningAction) ||
          input.action === ("author" satisfies PlanningAction))
      ) {
        await roleMilestone(
          this.state.api,
          sessionId,
          `Planning ${input.action} failed: ${errorMessage(error)}. This host-published cause is authoritative if the tool result was lost.`,
          { action: `planning-${input.action}-failed` },
        )
      }
      throw error
    }
  }
  /** The chat's `author` call: the conversation's one planning operation, shown on its run's card. */
  private async authorFromChat(
    sessionId: string,
    input: { slug?: string; plans?: unknown },
    signal: AbortSignal,
  ): Promise<unknown> {
    const run = this.state.runs.get(sessionId)
    if (!run) {
      throw new Error("run discovery from the main chat before authoring")
    }
    if (run.operation) {
      throw new Error("planning operation already active in this conversation")
    }
    showAuthoring(run, input.plans)
    let failure: string | undefined
    try {
      return await operation(run, signal, () =>
        author(this.state, { sessionId, run, slug: input.slug ?? "", plans: input.plans ?? [] }),
      )
    } catch (error) {
      failure = errorMessage(error)
      throw error
    } finally {
      this.settleAuthoring(sessionId, run, failure)
    }
  }
  /**
   * A run the authoring ended is gone with its card; one it left open waits for the chat, and one a
   * person stopped is dropped with it.
   */
  private settleAuthoring(sessionId: string, run: PlanningRun, failure: string | undefined): void {
    if (run.card?.stopped.aborted && this.state.runs.get(sessionId) === run) {
      ignoreRejection(forgetRun(this.state, sessionId))
      this.state.requests.delete(sessionId)
      planningRegistry().owners.delete(sessionId)
      return
    }
    if (failure === undefined) {
      showWaitingForChat(run)
      return
    }
    showWaitingForChat(run, { kind: "author-failed", cause: failure })
  }
  /** Cancel active roles, await cleanup, and retain branches, commits and transcripts. */
  async dispose(): Promise<void> {
    this.state.lifetime.abort(new Error("planning plugin unloaded"))
    // Every planning on screen is cut short by the unload, and says so until it is planned again.
    const closed = [...this.state.views].map(([sessionId, view]) =>
      closeView(this.state, sessionId, view, {
        kind: "interrupted",
        cause: "Makina was unloaded before the planning finished.",
        record: this.state.runs.get(sessionId)?.record,
      }),
    )
    const runs = [...this.state.runs.values()]
    for (const run of runs) {
      run.controller.abort(new Error("planning plugin unloaded"))
    }
    await Promise.allSettled(
      runs.flatMap((run) => {
        if (run.operation) {
          return [run.operation]
        }
        return []
      }),
    )
    await Promise.all([...this.state.runs.keys()].map((id) => forgetRun(this.state, id)))
    await Promise.all(closed)
    this.state.requests.clear()
    for (const [sessionId, owner] of planningRegistry().owners) {
      if (owner === this) {
        planningRegistry().owners.delete(sessionId)
      }
    }
  }
}

export type { PlanningAction, PlanningOptions }
export { PLANNING_ACTIONS, Planning }

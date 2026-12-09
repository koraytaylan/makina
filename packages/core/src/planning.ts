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
import { planningAttachments } from "./planningPrompts.ts"
import {
  forgetRun,
  type PlanningOwner,
  type PlanningState,
  planningRegistry,
  showAuthoring,
  showWaitingForChat,
} from "./planningState.ts"
import { createKeyedSerializer } from "./sequential.ts"
import { roleMilestone } from "./sessionActivity.ts"
import type { PromptAttachments, SessionApi } from "./sessions.ts"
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
    this.state.requests.set(sessionId, planningAttachments(attachments))
    planningRegistry().owners.set(sessionId, this)
  }

  /**
   * Release a command's request after it failed to start once begin replaced it (the
   * plan-author handoff or its session prompt admission rejected): only an idle
   * registration with no run is dropped, so retained discovery, active work and other
   * instances' sessions are never affected.
   */
  abandon(sessionId: string): void {
    const owner = planningRegistry().owners.get(sessionId)
    if (owner && owner !== this) {
      owner.abandon(sessionId)
      return
    }
    if (this.state.runs.has(sessionId)) {
      return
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
    try {
      return await operation(run, signal, () =>
        author(this.state, { sessionId, run, slug: input.slug ?? "", plans: input.plans ?? [] }),
      )
    } finally {
      // A run the authoring ended is gone with its card; one it left open waits for the chat.
      showWaitingForChat(run)
    }
  }
  /** Cancel active roles, await cleanup, and retain branches, commits and transcripts. */
  async dispose(): Promise<void> {
    this.state.lifetime.abort(new Error("planning plugin unloaded"))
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

/** Planning host state shared by the planning modules: the owner registry, the per-session bindings and the state every planning operation reads. */
import type { TrackedSessionDeps } from "./factoryRoleSessions.ts"
import type { ReadinessModelLookup } from "./feasibilityModels.ts"
import { reloadSafeRegistry } from "./hostRegistry.ts"
import { ignoreRejection } from "./noop.ts"
import { planningCause } from "./planningFindings.ts"
import {
  openPlanningView,
  type PlanningClose,
  type PlanningStep,
  type PlanningView,
} from "./planningOperation.ts"
import type { PlanBrief, PlanningRecord, PlanningRun } from "./planningTypes.ts"
import type { KeyedSerializer } from "./sequential.ts"
import type { PromptAttachments, SessionApi } from "./sessions.ts"
import type { ToolCalling } from "./types.ts"

interface PlanningRegistry {
  owners: Map<string, PlanningOwner>
  activeRepositories: Set<string>
}

// Location-scoped plugin instances must dispatch to the host that admitted the session.
// Keep ownership across module reloads, but never transfer a disposed owner's authority.
function planningRegistry(): PlanningRegistry {
  return reloadSafeRegistry<PlanningRegistry>("planning-owners", () => ({
    owners: new Map<string, PlanningOwner>(),
    activeRepositories: new Set<string>(),
  }))
}

interface PlanningBinding {
  run: PlanningRun
  plan?: PlanBrief
  release?: () => void
  nested: number
  packets: Set<string>
  /** Set once the owning role released its slot for good; a late re-acquire must not outlive it. */
  finished?: boolean
}

/** What a planning a person stopped refuses a further step with. */
const HALTED_PLANNING =
  "this planning was stopped by a person; start it again with /makina-plan when they ask"

/** End `view`, the conversation's planning on screen, as `close` says; it never rejects. */
function closeView(
  state: PlanningState,
  sessionId: string,
  view: PlanningView,
  close?: PlanningClose,
): Promise<void> {
  if (state.views.get(sessionId) === view) {
    state.views.delete(sessionId)
  }
  return view.end(close)
}

/**
 * Drop the conversation's run from `state` and, when the run opened its own card, end it as `close`
 * says. Resolves once the card is settled; it never rejects, so a caller that has no use for the
 * wait ignores it.
 */
function forgetRun(state: PlanningState, sessionId: string, close?: PlanningClose): Promise<void> {
  const run = state.runs.get(sessionId)
  state.runs.delete(sessionId)
  if (run?.ownsCard && run.card) {
    return closeView(state, sessionId, run.card, close)
  }
  return Promise.resolve()
}

/**
 * A person stopped the conversation's planning: nothing further is admitted until a new command. A
 * working one is aborted through its operation; one waiting for its chat is dropped here.
 */
function haltPlanning(state: PlanningState, sessionId: string, view: PlanningView): void {
  state.halted.add(sessionId)
  const run = state.runs.get(sessionId)
  if (run?.card !== view) {
    ignoreRejection(closeView(state, sessionId, view))
    return
  }
  if (run.operation) {
    return
  }
  if (!run.ownsCard) {
    ignoreRejection(closeView(state, sessionId, view))
    return
  }
  ignoreRejection(forgetRun(state, sessionId))
  state.requests.delete(sessionId)
  if (planningRegistry().owners.get(sessionId) === state.owner) {
    planningRegistry().owners.delete(sessionId)
  }
}

/** The conversation's planning on screen, opened at `step` when it has none. */
async function viewFor(
  state: PlanningState,
  sessionId: string,
  planning: { root: string; objective: string; step: PlanningStep },
): Promise<PlanningView> {
  const held = state.views.get(sessionId)
  if (held) {
    return held
  }
  const view = await openPlanningView(planning.root, planning.objective, planning.step, state.log)
  state.views.set(sessionId, view)
  view.stopped.addEventListener("abort", () => haltPlanning(state, sessionId, view), {
    once: true,
  })
  return view
}

/** How a planning that threw `error` ends: interrupted when the host or the request aborted it. */
function closeForError(
  state: PlanningState,
  error: unknown,
  record?: PlanningRecord,
  signal?: AbortSignal,
): PlanningClose {
  let kind: "failed" | "interrupted" = "failed"
  if (state.lifetime.signal.aborted || signal?.aborted) {
    kind = "interrupted"
  }
  return { kind, cause: planningCause(error), ...(record?.branch && { record }) }
}

/** A model-led run's card, between two operations: it waits for the chat's model. */
function showWaitingForChat(run: PlanningRun, step: PlanningStep = { kind: "discovered" }): void {
  if (run.ownsCard) {
    run.card?.step(step)
  }
}

/** A model-led run's card while the batch is authored, with the plan count when the request gave a list. */
function showAuthoring(run: PlanningRun, plans: unknown): void {
  if (run.ownsCard) {
    run.card?.step({ kind: "authoring", ...(Array.isArray(plans) && { plans: plans.length }) })
  }
}

/** The step of a planning accepted before its discovery: the chat restates the goal, or starts it. */
type AnnouncedStep = "restating" | "preparing"

/** The planning host state a planning operation reads: its owner, sessions, bindings and commit chains. */
export interface PlanningState {
  readonly owner: PlanningOwner
  readonly api: SessionApi
  readonly modelExists: ReadinessModelLookup
  readonly log: (message: string) => void
  readonly toolCalling: ToolCalling
  readonly tracking: Omit<TrackedSessionDeps, "api">
  readonly runs: Map<string, PlanningRun>
  /** Each conversation's planning on screen, from the moment it is accepted. */
  readonly views: Map<string, PlanningView>
  /** Conversations whose planning a person stopped, until a new command. */
  readonly halted: Set<string>
  readonly bindings: Map<string, PlanningBinding>
  readonly requests: Map<string, PromptAttachments>
  readonly commits: KeyedSerializer
  readonly lifetime: AbortController
}

/** The session-facing surface of a planning host, which the registry dispatches to. */
export interface PlanningOwner {
  begin: (sessionId: string, attachments?: PromptAttachments) => void
  announce: (sessionId: string, objective: string, kind: AnnouncedStep) => Promise<void>
  abandon: (sessionId: string, cause?: string) => void
  execute: (sessionId: string, raw: unknown, signal: AbortSignal) => Promise<unknown>
}

export {
  type AnnouncedStep,
  closeForError,
  closeView,
  forgetRun,
  HALTED_PLANNING,
  type PlanningBinding,
  planningRegistry,
  showAuthoring,
  showWaitingForChat,
  viewFor,
}

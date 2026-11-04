/** Planning host state shared by the planning modules: the owner registry, the per-session bindings and the state every planning operation reads. */
import type { TrackedSessionDeps } from "./factoryRoleSessions.ts"
import type { ReadinessModelLookup } from "./feasibilityModels.ts"
import { reloadSafeRegistry } from "./hostRegistry.ts"
import type { PlanBrief, PlanningRun } from "./planningTypes.ts"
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

/** The planning host state a planning operation reads: its owner, sessions, bindings and commit chains. */
export interface PlanningState {
  readonly owner: PlanningOwner
  readonly api: SessionApi
  readonly modelExists: ReadinessModelLookup
  readonly log: (message: string) => void
  readonly toolCalling: ToolCalling
  readonly tracking: Omit<TrackedSessionDeps, "api">
  readonly runs: Map<string, PlanningRun>
  readonly bindings: Map<string, PlanningBinding>
  readonly requests: Map<string, PromptAttachments>
  readonly commits: KeyedSerializer
  readonly lifetime: AbortController
}

/** The session-facing surface of a planning host, which the registry dispatches to. */
export interface PlanningOwner {
  begin: (sessionId: string, attachments?: PromptAttachments) => void
  abandon: (sessionId: string) => void
  execute: (sessionId: string, raw: unknown, signal: AbortSignal) => Promise<unknown>
}

export { type PlanningBinding, planningRegistry }

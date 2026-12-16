/**
 * Host-neutral session shapes the core uses in place of the Code Mode host's session, message and model
 * records. Each host maps its own records onto these types at its SessionApi boundary.
 */

import type { TokenTotals } from "./tokenUsage.ts"
import type { PermissionRule } from "./types.ts"

/** How one turn ended; `interrupted` only when this engine asked for the interrupt. */
export type TurnOutcome = "succeeded" | "failed" | "interrupted"

/** The task a role session works on, for a host that shows it beside that task. */
export interface RoleTaskRef {
  readonly plan: string
  readonly task: string
}

/** Everything a host needs to create a session bound to one checkout. */
export interface SessionSpec {
  readonly title: string
  readonly parentId: string | undefined
  /** The checkout the session must run in, bound at create. */
  readonly directory: string
  readonly rules: readonly PermissionRule[]
  /** Host grammar string, always explicit, never a catalog default. */
  readonly model: string
  /** Present on a role of a task its host drives. */
  readonly task?: RoleTaskRef
}

/** The session facts the core reads back; `directory` replaces the Code Mode host's `location`. */
export interface SessionInfo {
  readonly id: string
  readonly directory: string | undefined
  readonly model: string | undefined
}

/** One transcript row, in the host-neutral form the core's context and token readers consume. */
export type TranscriptMessage =
  | { readonly type: "user"; readonly id: string; readonly text: string }
  /** A host tool's progress alone, never a reply or an admission. */
  | { readonly type: "activity"; readonly id: string; readonly activity: string }
  | {
      readonly type: "assistant"
      readonly id: string
      readonly text: string
      /** Opaque evidence of tool progress, kept separate from the assistant's words. */
      readonly activity?: string
      readonly model?: string
      readonly finish?: string
      readonly error?: unknown
      readonly tokens?: TokenTotals
    }
  | {
      readonly type: "compaction"
      readonly id: string
      readonly status: "completed" | "running"
      readonly tokens?: TokenTotals
    }
  | {
      readonly type: "idle"
      readonly id?: string
      readonly outcome: TurnOutcome
      readonly error?: unknown
    }

/** A host's model grammar: local syntax checks only, never a catalog lookup. */
export interface ModelGrammar {
  readonly accepts: (reference: string) => boolean
  /** Refusal naming the host's own accepted form. */
  readonly invalid: (role: string, value: string) => string
  /** Host-neutral wording for a model the host does not offer. */
  readonly unavailable: (role: string, value: string) => string
}

import type { SessionApi } from "../src/sessions.ts"

export type Kind =
  | "develop"
  | "review"
  | "takeover"
  | "diagnose"
  | "resolve"
  | "integration"
  | "finalIntegration"
  | "integrationFix"
  | "amendment"
  | "orchestrate"
  | "architect"

/** Everything a scripted handler learns about the packet it answers. */
export interface Scripted {
  kind: Kind
  prompt: string
  /** The task file the packet belongs to (verdict retries inherit the last one). */
  task: string
  /** 1-based ordinal of packets of this kind for this task (verdict retries count). */
  ordinal: number
}

export type ScriptHandler = (input: Scripted) => Promise<string> | string

export type SessionMoveInput = Parameters<NonNullable<SessionApi["move"]>>[0]

export interface Script {
  orchestrate?: ScriptHandler
  architect?: ScriptHandler
  develop?: ScriptHandler
  review?: ScriptHandler
  takeover?: ScriptHandler
  diagnose?: ScriptHandler
  resolve?: ScriptHandler
  integration?: ScriptHandler
  finalIntegration?: ScriptHandler
  integrationFix?: ScriptHandler
  amendment?: ScriptHandler
}

/** Usage the fake host reports on every assistant turn. */
export const E2E_TURN_USAGE = { input: 10, output: 2, reasoning: 0, cache: { read: 100, write: 0 } }

export const E2E_TURN_TOTAL = 112

/** One scripted conversation: the invoking session or a spawned role subagent. */
export interface FakeSession {
  id: string
  title: string
  directory: string
  turns: Array<{ role: "user" | "assistant"; text: string }>
  prompts: string[]
  counts: Map<string, number>
  lastKind: Kind
  lastTask: string
  inFlight: number
  actorTurn?: Promise<void>
  actorSignal?: AbortController
}

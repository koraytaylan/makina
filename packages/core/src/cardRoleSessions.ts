/**
 * The role sessions that show as an agent row on a card. A spawn reports its session running and
 * registers where the row goes; the finish of the session, which holds no card, finds it again by
 * the session's id and reports how its turn ended. A report is an observation: nothing here
 * changes how a session runs, is stopped or is judged.
 */
import type { AgentReport } from "./cardAgents.ts"
import { isStopFallout } from "./factoryStop.ts"
import { reloadSafeRegistry } from "./hostRegistry.ts"
import type { CardAgentSink } from "./taskStages.ts"

/** Sessions the registry remembers; the one registered longest ago is forgotten first. */
const MAX_REPORTED_SESSIONS = 256

/** The registry name the reported sessions live under. */
const REPORTED_SESSIONS_REGISTRY = "cardRoleSessions"

/** How a role's turn settled: the value it returned, or the error it ended with. */
type RoleTurnOutcome = { value: unknown } | { error: unknown }

/** What a spawn says of its session's row: the role, its note and where the row goes. */
interface SpawnedAgent {
  role: string
  note?: string
  /** None reports nothing: a spawn that knows no card or whose run has no listener. */
  sink: CardAgentSink | undefined
}

/** The row of one registered session, and the turn it last settled with. */
interface ReportedSession {
  readonly sink: CardAgentSink
  readonly row: Pick<AgentReport, "id" | "kind" | "role" | "note" | "model">
  /** The signal the session's turn is bound to, which tells a stop's fallout from a failure. */
  readonly signal: AbortSignal | undefined
  turn?: RoleTurnOutcome
}

function reportedSessions(): Map<string, ReportedSession> {
  return reloadSafeRegistry(REPORTED_SESSIONS_REGISTRY, () => new Map<string, ReportedSession>())
}

/**
 * Report a spawned session running on its card and remember where its end goes. A spawn that gives
 * no sink registers nothing.
 */
function reportRoleStart(
  sessionId: string,
  spawn: { model: string; signal?: AbortSignal },
  agent: SpawnedAgent | undefined,
): void {
  if (agent?.sink === undefined) {
    return
  }
  const { sink, role, note } = agent
  const row = { id: sessionId, kind: "role" as const, role, note, model: spawn.model }
  const sessions = reportedSessions()
  sessions.delete(sessionId)
  sessions.set(sessionId, { sink, row, signal: spawn.signal })
  for (const oldest of sessions.keys()) {
    if (sessions.size <= MAX_REPORTED_SESSIONS) {
      break
    }
    sessions.delete(oldest)
  }
  sink({ ...row, state: "running", at: Date.now() })
}

/** Remember how the session's turn settled, for the end its finish reports when it is told no outcome. */
function recordRoleTurn(sessionId: string, outcome: RoleTurnOutcome): void {
  const session = reportedSessions().get(sessionId)
  if (session !== undefined) {
    session.turn = outcome
  }
}

/** `done` after a turn that returned, `stopped` after one a stop ended or none that settled, `failed` otherwise. */
function endState(
  session: ReportedSession,
  outcome: RoleTurnOutcome | undefined,
): AgentReport["state"] {
  if (outcome === undefined) {
    return "stopped"
  }
  if (!("error" in outcome)) {
    return "done"
  }
  if (isStopFallout(outcome.error, session.signal)) {
    return "stopped"
  }
  return "failed"
}

/**
 * Report a session's end once, after its finish is confirmed, and forget it. `outcome` is the turn
 * the finish follows; without one, the turn recorded by {@link recordRoleTurn}. A session that was
 * never registered reports nothing.
 */
function reportRoleEnd(sessionId: string, outcome?: RoleTurnOutcome): void {
  const sessions = reportedSessions()
  const session = sessions.get(sessionId)
  if (session === undefined) {
    return
  }
  sessions.delete(sessionId)
  session.sink({
    ...session.row,
    state: endState(session, outcome ?? session.turn),
    at: Date.now(),
  })
}

export type { RoleTurnOutcome, SpawnedAgent }
export { MAX_REPORTED_SESSIONS, recordRoleTurn, reportedSessions, reportRoleEnd, reportRoleStart }

/**
 * Shared state of one role process: its session record, the turn and control waiters, the event bound and the group-signal and abort helpers that every role-process path uses.
 */

import type { ChildProcessByStdio } from "node:child_process"
import type { Readable, Writable } from "node:stream"
import type {
  ExitEvent,
  RoleEvent,
  RoleFlags,
  RoleProcess,
  RoleSpec,
  TurnEvent,
} from "./roleContract.ts"

/** The stream-json wire names of the fields a role writes; the engine spells them in camelCase, the wire in snake_case. */
const WIRE_PARENT_TOOL_USE_ID = "parent_tool_use_id"
const WIRE_REQUEST_ID = "request_id"
const WIRE_SESSION_ID = "session_id"

interface ControlWaiter {
  readonly resolve: (response: JsonRecord) => void
  readonly reject: (error: Error) => void
}

/** Derives a role's flags from its spec; production passes the rules module's roleFlags. */
type RoleFlagsOf = (spec: RoleSpec) => RoleFlags

type ChildProcess = ChildProcessByStdio<Writable, Readable, Readable>

type TurnResult = Pick<TurnEvent, "outcome" | "error" | "tokens" | "lostToExit">

type JsonRecord = Record<string, unknown>

const ROLE_PERMISSION_MODE = "dontAsk"

/** Bound on one stream-json record read from the process's stdout. */
const MAX_ROLE_STREAM_LINE_BYTES = 4_194_304

/** Bound on one turn's text written to the process's stdin. */
const MAX_ROLE_TURN_BYTES = 1_048_576

const ROLE_START_TIMEOUT_MS = 30_000

const ROLE_CONTROL_TIMEOUT_MS = 30_000

/** Bound on one turn's stdin write; a write still unconfirmed at the bound fails the process closed. */
const ROLE_TURN_WRITE_TIMEOUT_MS = 30_000

/** Most events one role process records for its lifetime; past it the process fails closed. */
const MAX_ROLE_PROCESS_EVENTS = 100_000

/**
 * Most characters of assistant text one role process retains in all. A reply that would pass it fails the
 * process closed, so a reply the core reads is never kept shortened.
 */
const MAX_ROLE_PROCESS_TEXT_CHARACTERS = 16_777_216

/** Terminal events (a turn's settlement and the exit) recorded past the bound: at most one turn is in flight, plus the exit. */
const MAX_TERMINAL_EVENTS_PAST_BOUND = 2

/** Control requests whose waiter gave up (abort or timeout) and may still be answered; more than this fails the process. */
const MAX_ABANDONED_CONTROL_REQUESTS = 64

/** Grace after the process exits for its last stdout records to drain before the process settles. */
const STREAM_DRAIN_MS = 2000

/** Time a SIGTERMed process has to exit before its group is SIGKILLed. */
const TERMINATE_GRACE_MS = 5000

const NEWLINE = 0x0a

interface Turn {
  readonly admissionId: string
  /** Index in the process's events of the turn's first event; its assistant records are the turn's own. */
  readonly eventStart: number
  /** Set while an interrupt for the turn is unanswered or acknowledged; a refusal clears it. */
  interruptRequested: boolean
  initValidated: boolean
  readonly done: Promise<TurnEvent>
  readonly settle: (event: TurnEvent) => void
}

/** Signals a process group; returns the failure text, or undefined when the signal was delivered or the group is gone. */
type GroupSignal = (pid: number, signal: NodeJS.Signals) => string | undefined

/** Mutable state of one role process; every transition goes through the functions below. */
interface Session {
  readonly executable: string
  readonly flagsOf: RoleFlagsOf
  /** Delivers a signal to the role's process group; a failure is its text. */
  readonly signalGroup: GroupSignal
  readonly events: RoleEvent[]
  /** Characters of assistant text in `events`, kept within `MAX_ROLE_PROCESS_TEXT_CHARACTERS`. */
  retainedTextCharacters: number
  readonly turns: Map<string, Turn>
  readonly controls: Map<string, ControlWaiter>
  /** Request ids whose waiter gave up while the process may still answer them; a late refusal fails the process. */
  readonly abandoned: Set<string>
  readonly exited: Promise<ExitEvent>
  readonly resolveExited: (event: ExitEvent) => void
  readonly rejectExited: (error: Error) => void
  handle: RoleProcess | undefined
  spec: RoleSpec | undefined
  flags: RoleFlags | undefined
  child: ChildProcess | undefined
  pendingTurn: Turn | undefined
  failure: string | undefined
  /** Set when the recorded failure is the late refusal of an interrupt, whose turn then settles as interrupted. */
  interruptFailure?: boolean
  /**
   * The text of the first group signal of this session that could not be delivered, undefined when every
   * signal was delivered. The exit then rejects with it and the pid record is kept, since it is the only way
   * to reap a surviving child, whatever the exit.
   */
  undeliveredGroup: string | undefined
  /**
   * Set when the exit could not remove the pid record, which then stays on disk. The exit stays rejected, and a
   * later `closeSession` removes the record and clears this flag.
   */
  pidRecordPending: boolean
  closing: boolean
  exitRecord: ExitEvent | undefined
  finished: boolean
  drainTimer: ReturnType<typeof setTimeout> | undefined
  stderrTail: string
  /** Timestamp of the most recent stream or turn activity observed for this process. */
  lastActivityAt: number
}

/** The name a role process's stream is journaled under, also before it has its session. */
function journalNameOf(session: Session): string {
  return session.spec?.sessionId ?? "unstarted-role"
}

export type { ChildProcess, GroupSignal, JsonRecord, RoleFlagsOf, Session, Turn, TurnResult }
export {
  journalNameOf,
  MAX_ABANDONED_CONTROL_REQUESTS,
  MAX_ROLE_PROCESS_EVENTS,
  MAX_ROLE_PROCESS_TEXT_CHARACTERS,
  MAX_ROLE_STREAM_LINE_BYTES,
  MAX_ROLE_TURN_BYTES,
  MAX_TERMINAL_EVENTS_PAST_BOUND,
  NEWLINE,
  ROLE_CONTROL_TIMEOUT_MS,
  ROLE_PERMISSION_MODE,
  ROLE_START_TIMEOUT_MS,
  ROLE_TURN_WRITE_TIMEOUT_MS,
  STREAM_DRAIN_MS,
  TERMINATE_GRACE_MS,
  WIRE_PARENT_TOOL_USE_ID,
  WIRE_REQUEST_ID,
  WIRE_SESSION_ID,
}

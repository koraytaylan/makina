/**
 * Shared state of one role process: its session record, the turn and control waiters, the event bound and the group-signal and abort helpers that every role-process path uses.
 */

import type { ChildProcessByStdio } from "node:child_process"
import { randomUUID } from "node:crypto"
import type { Readable, Writable } from "node:stream"
import { asRefusal, errorMessage } from "../errorMessage.ts"
import { noop } from "../noop.ts"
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

/** Remembers a control request whose waiter gave up; too many fail the process rather than grow without bound. */
function abandonControl(session: Session, requestId: string): void {
  if (session.abandoned.size >= MAX_ABANDONED_CONTROL_REQUESTS) {
    failSession(
      session,
      `role process abandoned more than ${MAX_ABANDONED_CONTROL_REQUESTS} control requests`,
    )
    return
  }
  session.abandoned.add(requestId)
}

/** Whether the process's stdin still accepts lines: false once it is destroyed or its end was written. */
function stdinOpen(session: Session): boolean {
  const stdin = session.child?.stdin
  return stdin !== undefined && !stdin.destroyed && !stdin.writableEnded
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

/**
 * A control request Claude answered with a refusal. Unlike a timeout or an abort, a refusal is a known
 * outcome: the request was not carried out.
 */
class ControlRefusedError extends Error {}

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
  /** Characters of assistant text in `events`, kept within {@link MAX_ROLE_PROCESS_TEXT_CHARACTERS}. */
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
   * The signal failure of the SIGKILL sent when the leader exited, when its group could not be signalled. The
   * exit then rejects and the pid record is kept, so the surviving group stays reapable.
   */
  exitSignalFailure: string | undefined
  /**
   * Whether any group signal of this session could not be delivered. The pid record is then the only
   * way to reap a surviving child, so the record is kept whatever the exit.
   */
  undeliveredGroup: boolean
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
}

/**
 * Appends one event to the process's record and returns whether it was recorded. An assistant reply whose text
 * would take the process past {@link MAX_ROLE_PROCESS_TEXT_CHARACTERS} in all is refused: it is dropped and the
 * process fails closed, so its turn settles failed rather than with shortened text. Past
 * {@link MAX_ROLE_PROCESS_EVENTS} events a process also fails closed, and only terminal events still record, one
 * turn settlement and then the exit, so at most {@link MAX_TERMINAL_EVENTS_PAST_BOUND} events follow the bound.
 * Every refusal drops the event, records the failure and kills the group.
 */
function recordEvent(session: Session, event: RoleEvent): boolean {
  if (session.events.length < MAX_ROLE_PROCESS_EVENTS) {
    // An assistant reply past the retained text bound is not recorded: the process fails closed, so its turn
    // settles failed rather than with shortened text.
    if (event.kind === "assistant") {
      const retained = session.retainedTextCharacters + event.text.length
      if (retained > MAX_ROLE_PROCESS_TEXT_CHARACTERS) {
        failSession(
          session,
          asRefusal(
            `role reply exceeded the ${MAX_ROLE_PROCESS_TEXT_CHARACTERS} character bound on text retained per process`,
          ),
        )
        return false
      }
      session.retainedTextCharacters = retained
    }
    session.events.push(event)
    return true
  }
  const past = session.events.length - MAX_ROLE_PROCESS_EVENTS
  const allowance: Partial<Record<RoleEvent["kind"], number>> = {
    turn: MAX_TERMINAL_EVENTS_PAST_BOUND - 1,
    exit: MAX_TERMINAL_EVENTS_PAST_BOUND,
  }
  const slots = allowance[event.kind]
  if (slots !== undefined && past < slots) {
    session.events.push(event)
    return true
  }
  failSession(session, `role process recorded more than ${MAX_ROLE_PROCESS_EVENTS} events`)
  return false
}

/** Records the first failure and kills the group; the exit then settles the turn in flight. */
function failSession(session: Session, message: string): void {
  session.failure ??= message
  if (session.child?.pid !== undefined && session.exitRecord === undefined) {
    signalGroupRecorded(session, session.child.pid, "SIGKILL")
  }
}

/** A stdin write whose answer is bounded by a deadline; see {@link writeWithDeadline}. */
interface DeadlineWrite<T> {
  /** The answer, which rejects at the deadline, on abort, or with the write's own refusal. */
  readonly answer: Promise<T>
  /** Whether stdin refused the write, so the process never received it. */
  readonly refused: () => boolean
  /** Clears the deadline timer; the caller invokes it in `finally`. */
  readonly dispose: () => void
}

/**
 * Writes one stdin record and bounds its answer by `timeoutMs` and `signal`. The deadline starts before the write, so a
 * stdin that never drains is bounded too. `answerOf` maps the write's confirmation to the answer. A write given up while
 * stdin has neither confirmed nor refused it runs `onUnconfirmed`, since it may still reach stdin later.
 */
function writeWithDeadline<T>(
  session: Session,
  record: JsonRecord,
  bound: {
    readonly timeoutMs: number
    readonly timeoutMessage: string
    readonly signal: AbortSignal | undefined
    readonly onUnconfirmed: () => void
  },
  answerOf: (confirmed: Promise<void>) => Promise<T>,
): DeadlineWrite<T> {
  let state: "pending" | "confirmed" | "refused" = "pending"
  const written = writeLine(session, record).then(
    () => {
      state = "confirmed"
    },
    (error: unknown) => {
      state = "refused"
      throw error
    },
  )
  let timer: ReturnType<typeof setTimeout> | undefined
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new Error(asRefusal(bound.timeoutMessage)))
    }, bound.timeoutMs)
  })
  let bounded = Promise.race([answerOf(written), deadline])
  if (bound.signal !== undefined) {
    bounded = untilAborted(bounded, bound.signal)
  }
  const answer = bounded.catch((error: unknown) => {
    if (state === "pending") {
      bound.onUnconfirmed()
    }
    throw error
  })
  return {
    answer,
    refused: () => state === "refused",
    dispose: () => clearTimeout(timer),
  }
}

/** One control request, bounded by `timeoutMs`; a `signal`, when given, also abandons the wait. */
async function sendControl(
  session: Session,
  request: JsonRecord,
  signal: AbortSignal | undefined,
  timeoutMs: number,
): Promise<JsonRecord> {
  const requestId = randomUUID()
  const reply = new Promise<JsonRecord>((resolve, reject) => {
    session.controls.set(requestId, { resolve, reject })
  })
  const write = writeWithDeadline<JsonRecord>(
    session,
    { type: "control_request", [WIRE_REQUEST_ID]: requestId, request },
    {
      timeoutMs,
      timeoutMessage: `role control request timed out after ${timeoutMs} ms`,
      signal,
      onUnconfirmed: noop,
    },
    (confirmed) => confirmed.then(() => reply),
  )
  try {
    return await write.answer
  } finally {
    write.dispose()
    // A request whose write was not refused and whose waiter is still pending gave up. Its write may still reach
    // stdin and be answered, so it is remembered, even when the write never confirmed. A refused write was never sent.
    if (session.controls.delete(requestId) && !write.refused()) {
      abandonControl(session, requestId)
    }
  }
}

function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    return Promise.reject(signal.reason)
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(signal.reason)
    signal.addEventListener("abort", onAbort, { once: true })
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort))
  })
}

function writeLine(session: Session, record: JsonRecord): Promise<void> {
  const stdin = session.child?.stdin
  if (stdin === undefined || !stdinOpen(session)) {
    return Promise.reject(new Error(asRefusal("role stdin is closed")))
  }
  return new Promise((resolve, reject) => {
    stdin.write(`${JSON.stringify(record)}\n`, (error) => {
      if (error) {
        failSession(session, `role stdin write failed: ${errorMessage(error)}`)
        reject(error)
        return
      }
      resolve()
    })
  })
}

function requireLive(session: Session): void {
  if (session.spec === undefined) {
    throw new Error(asRefusal("role process has not been started"))
  }
  if (session.exitRecord !== undefined || session.failure !== undefined) {
    throw new Error(asRefusal(`role process ${session.spec.sessionId} is no longer running`))
  }
}

/**
 * Signals a role's process group. A failed signal is kept on the session, so the teardown outcome names
 * it instead of dropping it; returns the failure text, or undefined when the signal was delivered.
 */
function signalGroupRecorded(
  session: Session,
  pid: number,
  signal: NodeJS.Signals,
): string | undefined {
  const failure = session.signalGroup(pid, signal)
  if (failure !== undefined) {
    session.undeliveredGroup = true
    session.failure ??= asRefusal(`role process group could not be signalled: ${failure}`)
  }
  return failure
}

/** True when `work` settles within `timeoutMs`; the timer is always cleared. */
async function settlesWithin(work: Promise<unknown>, timeoutMs: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const deadline = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), timeoutMs)
  })
  const settled = work.then(
    () => true,
    () => true,
  )
  try {
    return await Promise.race([settled, deadline])
  } finally {
    clearTimeout(timer)
  }
}

export { WIRE_PARENT_TOOL_USE_ID, WIRE_REQUEST_ID, WIRE_SESSION_ID }
export {
  ROLE_PERMISSION_MODE,
  MAX_ROLE_STREAM_LINE_BYTES,
  MAX_ROLE_TURN_BYTES,
  ROLE_START_TIMEOUT_MS,
  ROLE_CONTROL_TIMEOUT_MS,
  ROLE_TURN_WRITE_TIMEOUT_MS,
  MAX_ROLE_PROCESS_EVENTS,
  MAX_ROLE_PROCESS_TEXT_CHARACTERS,
  MAX_TERMINAL_EVENTS_PAST_BOUND,
  MAX_ABANDONED_CONTROL_REQUESTS,
  STREAM_DRAIN_MS,
  TERMINATE_GRACE_MS,
  NEWLINE,
  ControlRefusedError,
  recordEvent,
  failSession,
  writeWithDeadline,
  sendControl,
  untilAborted,
  requireLive,
  signalGroupRecorded,
  settlesWithin,
}
export type { RoleFlagsOf, ChildProcess, TurnResult, JsonRecord, Turn, GroupSignal, Session }

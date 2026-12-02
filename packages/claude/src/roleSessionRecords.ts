/**
 * Stream and turn record helpers of a role process: the bounded event record, the failure and group
 * signal transitions every role-process path shares, and the control-request and stdin state checks.
 */

import { asRefusal } from "@makina/core/errorMessage.ts"
import type { RoleEvent } from "./roleContract.ts"
import {
  MAX_ABANDONED_CONTROL_REQUESTS,
  MAX_ROLE_PROCESS_EVENTS,
  MAX_ROLE_PROCESS_TEXT_CHARACTERS,
  MAX_TERMINAL_EVENTS_PAST_BOUND,
  type Session,
} from "./roleSession.ts"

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

/**
 * Appends one event to the process's record and returns whether it was recorded. An assistant reply whose text
 * would take the process past `MAX_ROLE_PROCESS_TEXT_CHARACTERS` in all is refused: it is dropped and the
 * process fails closed, so its turn settles failed rather than with shortened text. Past
 * `MAX_ROLE_PROCESS_EVENTS` events a process also fails closed, and only terminal events still record, one
 * turn settlement and then the exit, so at most `MAX_TERMINAL_EVENTS_PAST_BOUND` events follow the bound.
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
    session.undeliveredGroup ??= failure
    session.failure ??= asRefusal(`role process group could not be signalled: ${failure}`)
  }
  return failure
}

export { abandonControl, failSession, recordEvent, requireLive, signalGroupRecorded, stdinOpen }

/**
 * Drives one role process once started: admits turns, interrupts and control requests, and closes the process group.
 */

import { asRefusal } from "../errorMessage.ts"
import { ignoreRejection, noop } from "../noop.ts"
import type { TurnEvent } from "./roleContract.ts"
import { removePidRecord } from "./roleProcessRegistry.ts"
import {
  ControlRefusedError,
  failSession,
  type JsonRecord,
  MAX_ROLE_TURN_BYTES,
  ROLE_CONTROL_TIMEOUT_MS,
  requireLive,
  type Session,
  sendControl,
  settlesWithin,
  signalGroupRecorded,
  TERMINATE_GRACE_MS,
  type Turn,
  untilAborted,
  WIRE_PARENT_TOOL_USE_ID,
  WIRE_SESSION_ID,
  writeLine,
} from "./roleSession.ts"

function newTurn(admissionId: string, eventStart: number): Turn {
  let settle: (event: TurnEvent) => void = () => undefined
  const done = new Promise<TurnEvent>((resolve) => {
    settle = resolve
  })
  return { admissionId, eventStart, interruptRequested: false, initValidated: false, done, settle }
}

/**
 * Terminates a role's group after its stdin close went unanswered: SIGTERM, then SIGKILL after the
 * terminate grace. A SIGKILL that still leaves the process running is refused with its failure.
 */
async function terminateGroup(session: Session, pid: number | undefined): Promise<void> {
  if (pid === undefined || session.exitRecord !== undefined) {
    return
  }
  signalGroupRecorded(session, pid, "SIGTERM")
  if (await settlesWithin(session.exited, TERMINATE_GRACE_MS)) {
    return
  }
  // An exit recorded during the grace has reaped the leader, so its pid is no longer signalled; the close awaits it.
  if (session.exitRecord !== undefined) {
    return
  }
  const killFailure = signalGroupRecorded(session, pid, "SIGKILL")
  if (!(await settlesWithin(session.exited, TERMINATE_GRACE_MS))) {
    let detail = ""
    if (killFailure !== undefined) {
      detail = `: ${killFailure}`
    }
    throw new Error(asRefusal(`role process ${pid} did not exit after SIGKILL${detail}`))
  }
}

/**
 * Writes one turn's stdin line, bounded by `timeoutMs` and the caller's signal. A write given up while
 * unconfirmed may still reach stdin later, so the process fails closed rather than run an unadmitted turn.
 */
async function writeTurnLine(
  session: Session,
  record: JsonRecord,
  signal: AbortSignal,
  timeoutMs: number,
): Promise<void> {
  let outcome: "pending" | "refused" = "pending"
  const written = writeLine(session, record).catch((error: unknown) => {
    outcome = "refused"
    throw error
  })
  let timer: ReturnType<typeof setTimeout> | undefined
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new Error(asRefusal(`role turn write timed out after ${timeoutMs} ms`)))
    }, timeoutMs)
  })
  try {
    await untilAborted(Promise.race([written, deadline]), signal)
  } catch (error) {
    if (outcome === "pending") {
      failSession(
        session,
        asRefusal("role turn write was abandoned before the process confirmed it"),
      )
    }
    throw error
  } finally {
    clearTimeout(timer)
  }
}

/** Frees a turn's reservation and its pending slot, so the next send is admitted and nothing waits on the turn. */
function releaseTurn(session: Session, turn: Turn): void {
  session.turns.delete(turn.admissionId)
  if (session.pendingTurn === turn) {
    session.pendingTurn = undefined
  }
}

/**
 * Admits one turn by writing it to stdin, within `timeoutMs` and `signal`. A write that fails, times out or
 * is aborted releases the turn. A write given up while unconfirmed also fails the process closed and kills its
 * group, so the unadmitted turn cannot run and a prompt is refused until the process's exit is recorded.
 */
export async function sendTurn(
  session: Session,
  input: { readonly admissionId: string; readonly text: string },
  signal: AbortSignal,
  timeoutMs: number,
): Promise<void> {
  const { admissionId, text } = input
  requireLive(session)
  const { spec } = session
  if (spec === undefined) {
    throw new Error(asRefusal("role process was not started"))
  }
  if (admissionId === "") {
    throw new Error(asRefusal("turn admission id is empty"))
  }
  if (text === "") {
    throw new Error(asRefusal("turn text is empty"))
  }
  if (Buffer.byteLength(text, "utf8") > MAX_ROLE_TURN_BYTES) {
    throw new Error(asRefusal(`turn text exceeds ${MAX_ROLE_TURN_BYTES} bytes`))
  }
  if (session.turns.has(admissionId)) {
    throw new Error(asRefusal(`admission ${admissionId} was already sent`))
  }
  if (session.pendingTurn !== undefined) {
    throw new Error(asRefusal("a turn is already in flight; one turn runs at a time"))
  }
  if (signal.aborted) {
    throw signal.reason
  }
  // Reserved before the write, so a concurrent send is refused while this one is written.
  const turn = newTurn(admissionId, session.events.length)
  session.turns.set(admissionId, turn)
  session.pendingTurn = turn
  try {
    await writeTurnLine(
      session,
      {
        type: "user",
        message: { role: "user", content: text },
        [WIRE_PARENT_TOOL_USE_ID]: null,
        [WIRE_SESSION_ID]: "",
      },
      signal,
      timeoutMs,
    )
  } catch (error) {
    releaseTurn(session, turn)
    throw error
  }
}

/** Resolves with the turn's event; an abort rejects only this wait, and the turn keeps running. */
export function awaitTurn(
  session: Session,
  admissionId: string,
  signal: AbortSignal,
): Promise<TurnEvent> {
  const turn = session.turns.get(admissionId)
  if (turn === undefined) {
    return Promise.reject(new Error(asRefusal(`no turn was admitted as ${admissionId}`)))
  }
  return untilAborted(turn.done, signal)
}

/**
 * Sends the role's control interrupt. The running turn is marked before the request is written, since
 * its outcome is unknown until answered; a refusal clears the mark, so the turn's own failure is not
 * settled as an interrupt. The process stays usable.
 */
export async function interruptRoleProcess(session: Session, signal: AbortSignal): Promise<void> {
  requireLive(session)
  const turn = session.pendingTurn
  if (turn !== undefined) {
    turn.interruptRequested = true
  }
  try {
    await sendControl(session, { subtype: "interrupt" }, signal, ROLE_CONTROL_TIMEOUT_MS)
  } catch (error) {
    if (turn !== undefined && error instanceof ControlRefusedError) {
      turn.interruptRequested = false
    }
    throw error
  }
}

/**
 * Stdin close, after interrupting any running turn. The process gets `graceMs` to exit, then SIGTERM,
 * then SIGKILL after {@link TERMINATE_GRACE_MS}; resolves once the process has exited. A process that
 * never started has nothing to close.
 */
export async function closeSession(session: Session, graceMs: number): Promise<void> {
  const { child } = session
  if (child === undefined) {
    return
  }
  if (session.exitRecord !== undefined) {
    await session.exited.catch(noop)
    // A pid record the exit could not remove is removed here, so a later end or drain frees the role.
    if (session.pidRecordPending && session.spec !== undefined) {
      await removePidRecord(session.spec.stateDir)
      session.pidRecordPending = false
      return
    }
    // A group the exit could not signal rejects the exit, so the close names it and its state is kept.
    await session.exited
    return
  }
  session.closing = true
  if (session.pendingTurn !== undefined) {
    ignoreRejection(sendControl(session, { subtype: "interrupt" }, undefined, graceMs))
  }
  child.stdin.end()
  // The exit may have been recorded during the grace, after the leader was reaped, so it is rechecked before any signal.
  if (!(await settlesWithin(session.exited, graceMs)) && session.exitRecord === undefined) {
    await terminateGroup(session, child.pid)
  }
  await session.exited
}

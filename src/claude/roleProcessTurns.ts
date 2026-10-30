/**
 * Drives one role process once started: admits turns, interrupts and control requests, and closes the process group.
 */

import { asRefusal } from "../errorMessage.ts"
import { ignoreRejection } from "../noop.ts"
import { SessionInterruptedError, TURN_INTERRUPTED_MESSAGE } from "../sessions.ts"
import type { RoleSpec } from "./roleContract.ts"
import { writeRoleRecord } from "./roleProcessStart.ts"
import {
  MAX_ROLE_TURN_BYTES,
  ROLE_CONTROL_TIMEOUT_MS,
  requireLive,
  type Session,
  sendControl,
  settlesWithin,
  signalGroupRecorded,
  stdinOpen,
  TERMINATE_GRACE_MS,
  type Turn,
  type TurnEvent,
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
  if (pid === undefined) {
    return
  }
  signalGroupRecorded(session, pid, "SIGTERM")
  if (await settlesWithin(session.exited, TERMINATE_GRACE_MS)) {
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

/** Drops a turn reserved by sendTurn that never reached the process's stdin. */
function releaseTurn(session: Session, turn: Turn): void {
  session.turns.delete(turn.admissionId)
  if (session.pendingTurn === turn) {
    session.pendingTurn = undefined
  }
}

/**
 * Records the session's first turn as sent, but only while stdin is open. A stop or close that lands
 * while the record is written takes the turn back, so the record never claims a turn Claude never received.
 */
async function recordFirstTurn(session: Session, spec: RoleSpec, turn: Turn): Promise<void> {
  if (!stdinOpen(session)) {
    releaseTurn(session, turn)
    throw new Error(asRefusal("role stdin is closed"))
  }
  try {
    await writeRoleRecord(spec, true)
  } catch (error) {
    releaseTurn(session, turn)
    throw error
  }
  if (turn.interruptRequested || !stdinOpen(session)) {
    try {
      await writeRoleRecord(spec, false)
    } finally {
      releaseTurn(session, turn)
    }
    if (turn.interruptRequested) {
      throw new SessionInterruptedError(TURN_INTERRUPTED_MESSAGE)
    }
    throw new Error(asRefusal("role stdin is closed"))
  }
  session.turnSent = true
}

export async function sendTurn(session: Session, admissionId: string, text: string): Promise<void> {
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
  // Reserved before the first await, so a concurrent send is refused while this one records its turn.
  const turn = newTurn(admissionId, session.events.length)
  session.turns.set(admissionId, turn)
  session.pendingTurn = turn
  if (!session.turnSent) {
    await recordFirstTurn(session, spec, turn)
  }
  await writeLine(session, {
    type: "user",
    message: { role: "user", content: text },
    [WIRE_PARENT_TOOL_USE_ID]: null,
    [WIRE_SESSION_ID]: "",
  })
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

export async function interruptSession(session: Session, signal: AbortSignal): Promise<void> {
  requireLive(session)
  if (session.pendingTurn !== undefined) {
    session.pendingTurn.interruptRequested = true
  }
  await sendControl(session, { subtype: "interrupt" }, signal, ROLE_CONTROL_TIMEOUT_MS)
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
    await session.exited.catch(() => undefined)
    return
  }
  session.closing = true
  if (session.pendingTurn !== undefined) {
    ignoreRejection(sendControl(session, { subtype: "interrupt" }, undefined, graceMs))
  }
  child.stdin.end()
  if (!(await settlesWithin(session.exited, graceMs))) {
    await terminateGroup(session, child.pid)
  }
  await session.exited
}

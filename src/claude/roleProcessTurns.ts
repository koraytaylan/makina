/**
 * Drives one role process once started: admits turns, interrupts and control requests, and closes the process group.
 */

import { asRefusal } from "../errorMessage.ts"
import { ignoreRejection } from "../noop.ts"
import { writeRoleRecord } from "./roleProcessStart.ts"
import {
  MAX_ROLE_TURN_BYTES,
  ROLE_CONTROL_TIMEOUT_MS,
  recordGroupSignal,
  requireLive,
  type Session,
  sendControl,
  settlesWithin,
  TERMINATE_GRACE_MS,
  type Turn,
  type TurnEvent,
  untilAborted,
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
  recordGroupSignal(session, session.signalGroup(pid, "SIGTERM"))
  if (await settlesWithin(session.exited, TERMINATE_GRACE_MS)) {
    return
  }
  const killFailure = session.signalGroup(pid, "SIGKILL")
  if (!(await settlesWithin(session.exited, TERMINATE_GRACE_MS))) {
    let detail = ""
    if (killFailure !== undefined) {
      detail = `: ${killFailure}`
    }
    throw new Error(asRefusal(`role process ${pid} did not exit after SIGKILL${detail}`))
  }
}

export async function sendTurn(session: Session, admissionId: string, text: string): Promise<void> {
  requireLive(session)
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
  if (!session.turnSent) {
    if (session.spec === undefined) {
      throw new Error(asRefusal("role process was not started"))
    }
    await writeRoleRecord(session.spec, true)
    session.turnSent = true
  }
  const turn = newTurn(admissionId, session.events.length)
  session.turns.set(admissionId, turn)
  session.pendingTurn = turn
  await writeLine(session, {
    type: "user",
    message: { role: "user", content: text },
    parentToolUseId: null,
    sessionId: "",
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
    const interrupt = sendControl(
      session,
      { subtype: "interrupt" },
      AbortSignal.timeout(graceMs),
      graceMs,
    )
    ignoreRejection(interrupt)
  }
  child.stdin.end()
  if (!(await settlesWithin(session.exited, graceMs))) {
    await terminateGroup(session, child.pid)
  }
  await session.exited
}

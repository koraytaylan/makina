/**
 * One role's headless Claude Code process, as the supervisor and session API use it: the factory that
 * builds a process for a role session, and the handle over its start, turns, control and close.
 */

import { ignoreRejection } from "@makina/core/noop.ts"
import { signalProcessGroup } from "@makina/core/processGroup.ts"
import type { CreateRoleProcess, ExitEvent, RoleProcess } from "./roleContract.ts"
import { startSession } from "./roleProcessStart.ts"
import { awaitTurn, closeSession, interruptRoleProcess, sendTurn } from "./roleProcessTurns.ts"
import {
  type GroupSignal,
  ROLE_TURN_WRITE_TIMEOUT_MS,
  type RoleFlagsOf,
  type Session,
} from "./roleSession.ts"

/** The factory the engine uses: each call yields a process for one role session, started later. */
function createRoleProcessFactory(
  flagsOf: RoleFlagsOf,
  signalGroup: GroupSignal = signalProcessGroup,
): CreateRoleProcess {
  return (executable) => newRoleProcess(executable, flagsOf, signalGroup)
}

function newRoleProcess(
  executable: string,
  flagsOf: RoleFlagsOf,
  signalGroup: GroupSignal,
): RoleProcess {
  let resolveExited: (event: ExitEvent) => void = () => undefined
  let rejectExited: (error: Error) => void = () => undefined
  const exited = new Promise<ExitEvent>((resolve, reject) => {
    resolveExited = resolve
    rejectExited = reject
  })
  // Callers that await `exited` still receive a rejection; this only marks it handled when nobody does.
  ignoreRejection(exited)
  const session: Session = {
    executable,
    flagsOf,
    signalGroup,
    events: [],
    retainedTextCharacters: 0,
    turns: new Map(),
    controls: new Map(),
    abandoned: new Set(),
    exited,
    resolveExited,
    rejectExited,
    handle: undefined,
    spec: undefined,
    flags: undefined,
    child: undefined,
    pendingTurn: undefined,
    failure: undefined,
    undeliveredGroup: undefined,
    pidRecordPending: false,
    closing: false,
    exitRecord: undefined,
    finished: false,
    drainTimer: undefined,
    stderrTail: "",
    lastActivityAt: Date.now(),
  }
  const handle: RoleProcess = {
    // The session id is known only once start receives the spec; it reads "" before that.
    get sessionId() {
      return session.spec?.sessionId ?? ""
    },
    start: (spec, signal) => startSession(session, spec, signal),
    send: (admissionId, text, signal) =>
      sendTurn(session, { admissionId, text }, signal, ROLE_TURN_WRITE_TIMEOUT_MS),
    awaitTurn: (admissionId, signal) => awaitTurn(session, admissionId, signal),
    events: () => session.events,
    interrupt: (signal) => interruptRoleProcess(session, signal),
    close: (graceMs) => closeSession(session, graceMs),
    exited,
    exiting: () => session.exitRecord !== undefined,
    lastActivityAt: () => session.lastActivityAt,
  }
  session.handle = handle
  return handle
}

export { createRoleProcessFactory }

/**
 * Settles a role process's exit: the pid record removal, the exit or group-signal rejection, and the failure text of a process that exited early.
 */

import { asRefusal } from "@makina/core/errorMessage.ts"
import type { ExitEvent } from "./roleContract.ts"
import { removePidRecord } from "./roleProcessRegistry.ts"
import type { Session } from "./roleSession.ts"

/** How a process exit ended: its signal, or else its exit code. */
function exitStatusOf(exit: ExitEvent): string {
  if (exit.signal !== null) {
    return `signal ${exit.signal}`
  }
  return `code ${String(exit.code)}`
}

/** The stderr tail appended to an exit message, empty when there is none. */
function tailDetailOf(tail: string): string {
  if (tail === "") {
    return ""
  }
  return `: ${tail}`
}

/** The refusal for a group that could not be signalled after its exit, whose pid record must stay. */
export function groupUngroupableError(groupFailure: string): GroupUngroupableError {
  return new GroupUngroupableError(
    asRefusal(`role process group could not be signalled after its exit: ${groupFailure}`),
  )
}

/** Resolves the exit, or rejects it with the group's signal failure so the close and the state removal see it. */
export function settleExit(session: Session, exit: ExitEvent): void {
  const groupFailure = session.undeliveredGroup
  if (groupFailure === undefined) {
    session.resolveExited(exit)
    return
  }
  session.rejectExited(groupUngroupableError(groupFailure))
}

export function exitMessage(session: Session, exit: ExitEvent): string {
  return exitedBefore(session, exit, "its turn result")
}

/** The failure of a process that exited before `what`: the session's failure, else its exit with the stderr tail. */
export function exitedBefore(session: Session, exit: ExitEvent, what: string): string {
  if (session.failure !== undefined) {
    return session.failure
  }
  const tail = session.stderrTail.trim()
  return `role process exited with ${exitStatusOf(exit)} before ${what}${tailDetailOf(tail)}`
}

/** Removes the pid record of a session that started, and settles at once for one that never did. */
export function removeRecordOf(session: Session): Promise<void> {
  if (session.spec === undefined) {
    return Promise.resolve()
  }
  return removePidRecord(session.spec.stateDir)
}

/**
 * A process whose exit settled but whose process group could not be signalled. The exit rejects with it, so
 * the supervisor tells it apart from an exit whose pid record could not be removed.
 */
export class GroupUngroupableError extends Error {}

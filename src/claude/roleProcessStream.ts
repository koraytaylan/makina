/**
 * Reads one role process stream: dispatches each record, validates init and results, settles turns and control requests, and finishes the process when it exits.
 */

import type { Readable } from "node:stream"
import { StringDecoder } from "node:string_decoder"
import { asRefusal, errorMessage } from "../errorMessage.ts"
import { excerpt, MAX_ROLE_SUMMARY_CHARACTERS } from "../excerpt.ts"
import type { TurnOutcome } from "../sessionShapes.ts"
import { emptyTokens, sumTokens, type TokenTotals, totalTokens } from "../tokenUsage.ts"
import type { ExitEvent, TurnEvent } from "./roleContract.ts"
import { checkInit } from "./roleProcessInit.ts"
import { removePidRecord, untrackRoleProcess } from "./roleProcessRegistry.ts"
import {
  type ChildProcess,
  ControlRefusedError,
  failSession,
  MAX_ROLE_STREAM_LINE_BYTES,
  NEWLINE,
  recordEvent,
  type Session,
  STREAM_DRAIN_MS,
  signalGroupRecorded,
  type Turn,
  type TurnResult,
} from "./roleSession.ts"
import {
  parseRoleStreamLine,
  type RoleControlLine,
  type RoleResultLine,
  type RoleStreamLine,
} from "./roleStream.ts"

/** Splits stdout on newlines by bytes, so each record decodes whole; an oversized record fails the process. */
function readStdout(session: Session, stdout: Readable): void {
  let pending: Buffer = Buffer.alloc(0)
  stdout.on("data", (chunk: Buffer) => {
    // A failed process is being killed: its remaining output is drained and dropped, never buffered.
    if (session.failure !== undefined) {
      pending = Buffer.alloc(0)
      return
    }
    pending = Buffer.concat([pending, chunk])
    let newline = pending.indexOf(NEWLINE)
    while (newline !== -1 && session.failure === undefined) {
      const record = pending.subarray(0, newline)
      pending = pending.subarray(newline + 1)
      if (record.length > MAX_ROLE_STREAM_LINE_BYTES) {
        failOversizedRecord(session)
      } else {
        handleStreamLine(session, record.toString("utf8"))
      }
      newline = pending.indexOf(NEWLINE)
    }
    if (session.failure === undefined && pending.length > MAX_ROLE_STREAM_LINE_BYTES) {
      failOversizedRecord(session)
    }
    if (session.failure !== undefined) {
      pending = Buffer.alloc(0)
    }
  })
}

/** Fails the process for a record past the stream-line bound, whether or not its newline has arrived. */
function failOversizedRecord(session: Session): void {
  failSession(session, `role stream record exceeded ${MAX_ROLE_STREAM_LINE_BYTES} bytes`)
}

function handleStreamLine(session: Session, raw: string): void {
  const line = raw.trim()
  if (line === "") {
    return
  }
  let parsed: RoleStreamLine
  try {
    parsed = parseRoleStreamLine(line)
  } catch (error) {
    failSession(session, `role stream record is malformed: ${errorMessage(error)}`)
    return
  }
  routeStreamLine(session, parsed)
}

function routeStreamLine(session: Session, line: RoleStreamLine): void {
  if (line.kind === "init") {
    checkInit(session, line)
  } else if (line.kind === "result") {
    completeTurn(session, line)
  } else if (line.kind === "control") {
    answerControl(session, line)
  } else if (line.kind === "event") {
    recordEvent(session, line.event)
  }
}

function completeTurn(session: Session, result: RoleResultLine): void {
  const turn = session.pendingTurn
  if (turn === undefined) {
    failSession(session, "role result arrived with no turn in flight")
    return
  }
  if (session.spec?.sessionId !== result.sessionId) {
    failSession(session, `role result reports session ${result.sessionId}`)
    return
  }
  if (!turn.initValidated) {
    failSession(session, "role result arrived before its init was validated")
    return
  }
  const interrupted = (turn.interruptRequested || session.closing) && result.outcome !== "succeeded"
  let outcome: TurnOutcome = result.outcome
  if (interrupted) {
    outcome = "interrupted"
  }
  settleTurn(session, turn, {
    outcome,
    error: result.error,
    tokens: settledTokens(session, turn, result.tokens),
  })
}

function settleTurn(session: Session, turn: Turn, result: TurnResult): void {
  if (session.pendingTurn === turn) {
    session.pendingTurn = undefined
  }
  const event: TurnEvent = { kind: "turn", admissionId: turn.admissionId, ...result }
  // A settlement the bound refuses is not on the record, so its turn fails with the process.
  if (!recordEvent(session, event)) {
    turn.settle({ ...event, outcome: "failed", error: session.failure })
    return
  }
  turn.settle(event)
}

function answerControl(session: Session, line: RoleControlLine): void {
  if (session.abandoned.delete(line.requestId)) {
    // A late refusal means the interrupt never reached the turn the engine already marked interrupted, so the
    // session fails closed; a late success was delivered, and the process stays usable.
    if (line.error !== undefined) {
      if (session.failure === undefined) {
        session.interruptFailure = true
      }
      failSession(
        session,
        `role control request was refused after its waiter gave up: ${line.error}`,
      )
    }
    return
  }
  const waiter = session.controls.get(line.requestId)
  if (waiter === undefined) {
    failSession(session, "role control response answers no request the engine sent")
    return
  }
  session.controls.delete(line.requestId)
  if (line.error === undefined) {
    waiter.resolve(line.response)
  } else {
    waiter.reject(new ControlRefusedError(asRefusal(`role control request: ${line.error}`)))
  }
}

/** Reaps leftovers in the group the moment the leader exits, then waits a bounded time for stdio to drain. */
function onExit(
  session: Session,
  child: ChildProcess,
  code: number | null,
  signal: NodeJS.Signals | null,
): void {
  session.exitRecord = { kind: "exit", code, signal }
  if (child.pid !== undefined) {
    session.exitSignalFailure = signalGroupRecorded(session, child.pid, "SIGKILL")
  }
  session.drainTimer = setTimeout(() => finish(session), STREAM_DRAIN_MS)
}

/** Settles the process once: the turn in flight, pending controls, the pid record and the exit. */
function finish(session: Session): void {
  if (session.finished || session.exitRecord === undefined) {
    return
  }
  session.finished = true
  clearTimeout(session.drainTimer)
  session.child?.stdout.destroy()
  session.child?.stderr.destroy()
  const exit = session.exitRecord
  // The turn settles before the exit is recorded, so an exit that fills the event bound cannot take the turn's slot.
  const turn = session.pendingTurn
  if (turn !== undefined) {
    // A recorded process failure settles the turn as failed with its text, even when a stop or interrupt coincides,
    // unless the interrupt's own late refusal caused it: that failure is the interrupt's, so the turn stays interrupted.
    let outcome: TurnOutcome = "failed"
    const stopCaused = session.failure === undefined || session.interruptFailure === true
    if (stopCaused && (session.closing || turn.interruptRequested)) {
      outcome = "interrupted"
    }
    settleTurn(session, turn, {
      outcome,
      error: exitMessage(session, exit),
      tokens: settledTokens(session, turn, emptyTokens()),
      lostToExit: outcome === "failed",
    })
  }
  recordEvent(session, exit)
  for (const [id, waiter] of session.controls) {
    session.controls.delete(id)
    waiter.reject(new Error(asRefusal(exitedBefore(session, exit, "answering a control request"))))
  }
  if (session.handle !== undefined && session.child !== undefined) {
    untrackRoleProcess(session.handle)
  }
  // A group any signal could not reach may still hold a child, and the pid record is the only way to reap
  // it, so the record is kept then (see settleExit for the exit's own failure).
  let record: Promise<void> = Promise.resolve()
  if (session.exitSignalFailure === undefined && !session.undeliveredGroup) {
    record = removeRecordOf(session)
  }
  record.then(
    () => settleExit(session, exit),
    (error: unknown) => {
      session.pidRecordPending = true
      session.rejectExited(new Error(errorMessage(error)))
    },
  )
}

/** Resolves the exit, or rejects it with the group's signal failure so the close and the state removal see it. */
function settleExit(session: Session, exit: ExitEvent): void {
  const groupFailure = session.exitSignalFailure
  if (groupFailure === undefined) {
    session.resolveExited(exit)
    return
  }
  session.rejectExited(
    new GroupUngroupableError(
      asRefusal(`role process group could not be signalled after its exit: ${groupFailure}`),
    ),
  )
}

function exitMessage(session: Session, exit: ExitEvent): string {
  return exitedBefore(session, exit, "its turn result")
}

/** The failure of a process that exited before `what`: the session's failure, else its exit with the stderr tail. */
function exitedBefore(session: Session, exit: ExitEvent, what: string): string {
  if (session.failure !== undefined) {
    return session.failure
  }
  const tail = session.stderrTail.trim()
  return `role process exited with ${exitStatusOf(exit)} before ${what}${tailDetailOf(tail)}`
}

/** Removes the pid record of a session that started, and settles at once for one that never did. */
function removeRecordOf(session: Session): Promise<void> {
  if (session.spec === undefined) {
    return Promise.resolve()
  }
  return removePidRecord(session.spec.stateDir)
}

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

/**
 * The turn's billed usage: the result's total, or, when the result reports none (an interrupted turn
 * does), the sum of its assistant messages' last recorded usage, counting each message once. Those
 * records carry usage taken as each message starts, so this sum is a lower bound on what was billed.
 */
function settledTokens(session: Session, turn: Turn, reported: TokenTotals): TokenTotals {
  if (totalTokens(reported) > 0) {
    return reported
  }
  const perMessage = new Map<string, TokenTotals>()
  for (const event of session.events.slice(turn.eventStart)) {
    if (event.kind === "assistant") {
      perMessage.set(event.messageId, event.tokens)
    }
  }
  return sumTokens(perMessage.values())
}

export function attachListeners(session: Session, child: ChildProcess): void {
  readStdout(session, child.stdout)
  // A decoder keeps a multi-byte character split across two stderr chunks whole.
  const stderr = new StringDecoder("utf8")
  child.stderr.on("data", (chunk: Buffer) => {
    session.stderrTail = excerpt(
      session.stderrTail + stderr.write(chunk),
      MAX_ROLE_SUMMARY_CHARACTERS,
    )
  })
  child.once("error", (error) => failSession(session, `role process error: ${errorMessage(error)}`))
  child.stdin.on("error", (error) =>
    failSession(session, `role stdin failed: ${errorMessage(error)}`),
  )
  child.once("exit", (code, signal) => onExit(session, child, code, signal))
  // "close" follows every exit and every spawn error, so it always settles the process.
  child.once("close", (code, signal) => {
    session.exitRecord ??= { kind: "exit", code, signal }
    finish(session)
  })
}

/**
 * A process whose exit settled but whose process group could not be signalled. The exit rejects with it, so
 * the supervisor tells it apart from an exit whose pid record could not be removed.
 */
export class GroupUngroupableError extends Error {}

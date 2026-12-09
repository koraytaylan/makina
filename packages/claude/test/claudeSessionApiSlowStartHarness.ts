/** Fixtures of the slow-start suites: a runtime with a short admission window and starts held on a gate. */
import { SESSION_ID_FIELD } from "@makina/core/externalKeys.ts"
import { ignoreRejection } from "@makina/core/noop.ts"
import { pollUntil } from "@makina/core/test/timing.ts"
import {
  type Api,
  boundSession,
  environmentedRole,
  type Harness,
  turn,
} from "./claudeSessionApiHarness.ts"

/** The admission window these suites give the runtime, far shorter than any gated start. */
export const WINDOW_MS = 20
/** The polling bound the slow-start suites wait on fake process events with. */
export const POLL = { attempts: 200, intervalMs: 5 }

/** The controls of one gated start: open lets it finish, fail rejects it. */
export interface StartGate {
  readonly open: () => void
  readonly fail: (error: Error) => void
}

/** Holds `h`'s next start on a gate the test opens or fails. */
export function gateStart(h: Harness): StartGate {
  let open: () => void = () => undefined
  let fail: (error: Error) => void = () => undefined
  const gate = new Promise<void>((resolve, reject) => {
    open = resolve
    fail = reject
  })
  // A test may fail the gate before a start slowed by a loaded machine has reached it. The start still meets
  // the rejection when it gets there; without a handler of its own the runtime would report it as unhandled first.
  ignoreRejection(gate)
  h.gateNextStart(gate)
  return { open, fail }
}

/** A bound session whose runtime admits a turn as starting after WINDOW_MS, with one environmented role. */
export async function windowedRole(
  makeScratch: () => Promise<string>,
): Promise<{ h: Harness; api: Api; sessionId: string }> {
  const { h, directory, api } = await boundSession(makeScratch)
  ;(h.runtime as { admissionStartWaitMs?: number }).admissionStartWaitMs = WINDOW_MS
  const sessionId = await environmentedRole(api, directory)
  return { h, api, sessionId }
}

/**
 * Runs the role's first turn `msg_1` to its end. The runtime admits the turn after WINDOW_MS even when the role's
 * process is still starting, which a loaded machine makes likely, so the turn is ended only once the process was
 * sent it: an end emitted before that would be lost, and the wait would never return.
 */
export async function finishFirstTurn(h: Harness, api: Api, sessionId: string): Promise<void> {
  await api.prompt({ [SESSION_ID_FIELD]: sessionId, text: "first", id: "msg_1" })
  if (!(await pollUntil(() => (h.processes[0]?.sent.length ?? 0) === 1, POLL))) {
    throw new Error("the first turn was never sent to the role's process")
  }
  h.processes[0]?.emit(turn("msg_1"))
  await api.wait({ [SESSION_ID_FIELD]: sessionId })
}

/** A windowed role whose first start is held on a gate. */
export async function slowRole(
  makeScratch: () => Promise<string>,
): Promise<{ h: Harness; api: Api; sessionId: string } & StartGate> {
  const role = await windowedRole(makeScratch)
  return { ...role, ...gateStart(role.h) }
}

/**
 * A windowed role that finished one turn and whose idle process then exited, so the supervisor's restart is held
 * on a gate.
 */
export async function exitedRole(
  makeScratch: () => Promise<string>,
): Promise<{ h: Harness; api: Api; sessionId: string } & StartGate> {
  const { h, api, sessionId } = await windowedRole(makeScratch)
  await finishFirstTurn(h, api, sessionId)
  const gate = gateStart(h)
  h.processes[0]?.exit(1)
  if (!(await pollUntil(() => h.processes.length === 2, POLL))) {
    throw new Error("the supervisor never restarted the role's exited process")
  }
  return { h, api, sessionId, ...gate }
}

/** An {@link exitedRole} whose next turn `msg_2` is admitted as starting behind the gated restart. */
export async function restartingRole(
  makeScratch: () => Promise<string>,
): Promise<{ h: Harness; api: Api; sessionId: string } & StartGate> {
  const role = await exitedRole(makeScratch)
  await role.api.prompt({ [SESSION_ID_FIELD]: role.sessionId, text: "second", id: "msg_2" })
  return role
}

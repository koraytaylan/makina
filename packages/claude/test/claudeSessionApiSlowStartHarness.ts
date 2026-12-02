/** Fixtures of the slow-start suites: a runtime with a short admission window and starts held on a gate. */
import { SESSION_ID_FIELD } from "@makina/core/externalKeys.ts"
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
  h.gateNextStart(
    new Promise<void>((resolve, reject) => {
      open = resolve
      fail = reject
    }),
  )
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

/** A windowed role whose first start is held on a gate. */
export async function slowRole(
  makeScratch: () => Promise<string>,
): Promise<{ h: Harness; api: Api; sessionId: string } & StartGate> {
  const role = await windowedRole(makeScratch)
  return { ...role, ...gateStart(role.h) }
}

/**
 * A windowed role that finished one turn, whose idle process then exited, so the supervisor's restart is held on
 * a gate, and whose next turn `msg_2` is admitted as starting behind that restart.
 */
export async function restartingRole(
  makeScratch: () => Promise<string>,
): Promise<{ h: Harness; api: Api; sessionId: string } & StartGate> {
  const { h, api, sessionId } = await windowedRole(makeScratch)
  await api.prompt({ [SESSION_ID_FIELD]: sessionId, text: "first", id: "msg_1" })
  h.processes[0]?.emit(turn("msg_1"))
  await api.wait({ [SESSION_ID_FIELD]: sessionId })
  const gate = gateStart(h)
  h.processes[0]?.exit(1)
  await pollUntil(() => h.processes.length === 2, POLL)
  await api.prompt({ [SESSION_ID_FIELD]: sessionId, text: "second", id: "msg_2" })
  return { h, api, sessionId, ...gate }
}

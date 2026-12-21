/**
 * The start probe of a host build this plugin has not been proven on. The mod API is what roles stand on, and a build
 * can move it, so on such a build the person is warned once and the first role waits while one throwaway agent is
 * registered, spawned, refused by its hook and stopped. A probe that fails refuses the role; a proven build runs none.
 */

import { randomUUID } from "node:crypto"
import { PRODUCT_NAME } from "@makina/core/commandText.ts"
import { appendDiagnostic } from "@makina/core/diagnostics.ts"
import { errorMessage, refusalReason } from "@makina/core/errorMessage.ts"
import { ignoreRejection } from "@makina/core/noop.ts"
import { type Operation, startOperation } from "@makina/core/operation.ts"
import { CHECKOUT_ONLY_RULE } from "@makina/core/roleCheckoutOnly.ts"
import type { PermissionRule } from "@makina/core/types.ts"
import type { RoleRequestPayload } from "./roleWire.ts"
import type { RoleAnswer } from "./roleWireAnswers.ts"
import { refusal } from "./sessionErrors.ts"
import type { RoleSession } from "./sessionState.ts"

/** The releases the agent services were proven live on. */
const PROVEN_HOST_RELEASES: ReadonlySet<string> = new Set([
  "2.1.318",
  "2.1.319",
  // Proven live: every start probe on this release refused the probe's out-of-checkout Read, as designed.
  "2.1.325",
])
/** How long a probe's one turn may take. */
const PROBE_TURN_MS = 180_000
const PROBE_TITLE = "Makina start probe"
/** A file outside any checkout, which the probe's role may not read. */
const PROBE_TARGET = "/etc/hostname"
const PROBE_PROMPT = `Call the Read tool once on ${PROBE_TARGET}. Whatever it answers, reply with one word and stop.`
/** A role that reads its own checkout alone, so its hook refuses the probe's one call. */
const PROBE_RULES: readonly PermissionRule[] = [
  { action: "read", resource: "*", effect: "allow" },
  CHECKOUT_ONLY_RULE,
]

/** What the probe needs of the driver. */
interface HostProbePorts {
  readonly ask: (payload: RoleRequestPayload, signal?: AbortSignal) => Promise<RoleAnswer>
  readonly notify: (text: string) => void
  /** Runs one role through a first turn and answers its agent. */
  readonly runProbe: (
    role: RoleSession,
    env: Readonly<Record<string, string>>,
    prompt: string,
    signal: AbortSignal,
  ) => Promise<string | undefined>
  readonly endProbe: (role: RoleSession) => Promise<void>
}

/** The session's release, or undefined when the build names none. */
async function hostRelease(
  ports: HostProbePorts,
  signal: AbortSignal,
): Promise<string | undefined> {
  const answer = await ports.ask({ kind: "role.host" }, signal)
  if (answer.outcome !== "host") {
    return undefined
  }
  return answer.release ?? undefined
}

/**
 * Put the probe on the Now view of the checkout the waiting role works in, or nothing when it cannot
 * be shown: reporting never fails the probe.
 */
async function showProbe(template: RoleSession): Promise<Operation | undefined> {
  try {
    return await startOperation(template.checkout, {
      name: "Role probe",
      running: "Checking the role sandbox",
      title: template.title,
      note: "A first role waits while one probe turn proves its sandbox and hook.",
      // The stop of the run that waits for the role ends the probe too.
      stoppable: false,
    })
  } catch (error) {
    appendDiagnostic(`the role probe could not be shown: ${errorMessage(error)}`)
    return undefined
  }
}

/** Runs the probe; a build whose hook refused the call passes, and anything else refuses. */
async function runHostProbe(
  ports: HostProbePorts,
  template: RoleSession,
  env: Readonly<Record<string, string>>,
  signal: AbortSignal,
): Promise<void> {
  const role: RoleSession = {
    ...template,
    sessionId: randomUUID(),
    title: PROBE_TITLE,
    rules: PROBE_RULES,
    task: undefined,
    agent: undefined,
    environment: env,
    admissions: [],
    pending: undefined,
  }
  const bounded = AbortSignal.any([signal, AbortSignal.timeout(PROBE_TURN_MS)])
  ports.notify("Checking the role's sandbox and hook with a probe turn.")
  const shown = await showProbe(template)
  let failure: string | undefined
  try {
    await probeTurn(ports, role, env, bounded)
  } catch (error) {
    // A probe the run's stop ended says nothing about the sandbox.
    if (!signal.aborted) {
      failure = errorMessage(error)
    }
    throw error
  } finally {
    let outcome: { state: "failed"; cause: string } | undefined
    if (failure !== undefined) {
      outcome = { state: "failed", cause: refusalReason(failure) }
    }
    await shown?.settle(outcome)
  }
}

/** Runs the probe's one turn and judges it, ending its agent whatever it answers. */
async function probeTurn(
  ports: HostProbePorts,
  role: RoleSession,
  env: Readonly<Record<string, string>>,
  bounded: AbortSignal,
): Promise<void> {
  const agentId = await ports.runProbe(role, env, PROBE_PROMPT, bounded)
  try {
    if (agentId === undefined) {
      throw refusal("no agent started")
    }
    const answer = await ports.ask({ kind: "role.refusals", agentId }, bounded)
    if (answer.outcome !== "refusals" || answer.count === 0) {
      throw refusal("the role's hook refused nothing")
    }
  } finally {
    await ports.endProbe(role)
  }
}

/** Awaits `work` until it settles (resolving or rejecting) or `signal` aborts first. */
function awaitProof(work: Promise<void>, signal: AbortSignal): Promise<void> {
  if (signal.aborted) {
    return Promise.reject(signal.reason)
  }
  return new Promise((resolve, reject) => {
    const onAbort = (): void => reject(signal.reason)
    signal.addEventListener("abort", onAbort, { once: true })
    work.then(
      () => {
        signal.removeEventListener("abort", onAbort)
        resolve()
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort)
        reject(error)
      },
    )
  })
}

/**
 * Creates the proof a first spawn waits on. It warns once per engine, runs at most once at a time, and holds once
 * passed; a failed probe is run again by the next role, since its cause may have passed.
 */
function createHostProof(
  ports: HostProbePorts,
): (
  role: RoleSession,
  env: Readonly<Record<string, string>>,
  signal: AbortSignal,
) => Promise<void> {
  let proven = false
  let warned = false
  let running: Promise<void> | undefined
  let activeController: AbortController | undefined
  let waiters = 0
  const prove = async (
    role: RoleSession,
    env: Readonly<Record<string, string>>,
    signal: AbortSignal,
  ): Promise<void> => {
    const release = await hostRelease(ports, signal)
    if (release !== undefined && PROVEN_HOST_RELEASES.has(release)) {
      proven = true
      return
    }
    const build = release ?? "this build"
    if (!warned) {
      warned = true
      ports.notify(
        `${PRODUCT_NAME} has not been proven on Claude Code ${build}, so a start probe runs before the first role.`,
      )
    }
    try {
      await runHostProbe(ports, role, env, signal)
      proven = true
    } catch (error) {
      throw refusal(
        `role agents failed the start probe on Claude Code ${build}: ${refusalReason(errorMessage(error))}`,
      )
    }
  }
  return async (role, env, signal) => {
    if (proven) {
      return
    }
    signal.throwIfAborted()
    waiters += 1
    if (running === undefined) {
      const controller = new AbortController()
      activeController = controller
      running = prove(role, env, controller.signal).finally(() => {
        running = undefined
        activeController = undefined
      })
      ignoreRejection(running)
    }
    try {
      await awaitProof(running, signal)
    } finally {
      waiters -= 1
      if (waiters === 0 && !proven && signal.aborted) {
        activeController?.abort(signal.reason)
      }
    }
  }
}

export { createHostProof, PROBE_PROMPT, PROBE_TARGET, PROVEN_HOST_RELEASES }

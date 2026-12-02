/**
 * A role's process lifecycle in the Claude Code session API: starting its process through the supervisor, finding the live one, waiting out a running turn, closing its processes and removing its state directory.
 */

import { rm } from "node:fs/promises"
import { join } from "node:path"
import { disposeInOrder, settleAll } from "@makina/core/dispose.ts"
import { asRefusal } from "@makina/core/errorMessage.ts"
import { ROLE_CLEANUP_LABEL, type RoleProcess, type RoleSpec } from "./roleContract.ts"
import { bridgeToolNamesOf } from "./roleRules.ts"
import { makeOwnedStateDirectory } from "./roleStateOwner.ts"
import { refusal } from "./sessionErrors.ts"
import type { ProcessRoleRuntime, RoleSession } from "./sessionState.ts"
import { hasExited, runningTurn } from "./sessionTranscript.ts"

/**
 * The role's live process, or undefined when none is running. A process that just exited is awaited so
 * the supervisor's restart, if any, has run before the answer is read; `signal` ends the waiting, so a
 * cancelled turn never waits out a slow restart.
 */
async function liveProcess(
  runtime: ProcessRoleRuntime,
  role: RoleSession,
  signal: AbortSignal,
): Promise<RoleProcess | undefined> {
  // A launch still starting, or a restart already launched after an exit, has no session id until its start
  // spawns, so every answer waits for the current start rather than returning a process that refuses turns.
  await unlessAborted(runtime.roles.startSettled(role.sessionId), signal)
  const current = runtime.roles.process(role.sessionId)
  if (current === undefined || !hasExited(current)) {
    return current
  }
  await unlessAborted(current.exited, signal)
  await unlessAborted(runtime.roles.startSettled(role.sessionId), signal)
  const relaunched = runtime.roles.process(role.sessionId)
  if (relaunched === undefined || hasExited(relaunched)) {
    return undefined
  }
  return relaunched
}

/** The refusal of a clear that meets a turn still running or starting after the grace. */
export const STILL_RUNNING_REFUSAL =
  "a role session is still running its turn; interrupt it before clearing its environment"

/**
 * Waits a bounded grace for a turn still starting (sessionRoleStart.ts) to be sent or fail, then refuses while it
 * still starts; a turn its start sent is then a running turn.
 */
export async function settleStartingTurn(role: RoleSession): Promise<void> {
  const { pending } = role
  if (pending === undefined || pending.failure !== undefined) {
    return
  }
  let settled = false
  await Promise.race([
    pending.settled.then(() => {
      settled = true
    }),
    new Promise((resolve) => setTimeout(resolve, ROLE_CLOSE_GRACE_MS).unref()),
  ])
  if (!settled) {
    throw new Error(asRefusal(STILL_RUNNING_REFUSAL))
  }
}

/**
 * Resolves once `work` settles, or rejects with the abort's reason when `signal` aborts first. Only the waiting
 * stops: a supervisor start keeps running, and its own close is what cancels it.
 */
export function unlessAborted(work: Promise<unknown>, signal: AbortSignal): Promise<void> {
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
      () => {
        signal.removeEventListener("abort", onAbort)
        resolve()
      },
    )
  })
}

/**
 * Starts the role's process through the supervisor, or returns the live one. A start the supervisor
 * refuses or fails leaves no process behind, since the supervisor closes its own failed start.
 */
export async function ensureProcess(
  runtime: ProcessRoleRuntime,
  role: RoleSession,
  env: Readonly<Record<string, string>>,
  signal: AbortSignal,
): Promise<RoleProcess> {
  const current = await liveProcess(runtime, role, signal)
  if (current !== undefined) {
    return current
  }
  if (role.bridge === undefined || role.bridgeToken === undefined) {
    const token = runtime.bridge.register({
      sessionId: role.sessionId,
      tools: bridgeToolNamesOf(role.rules),
      invoke: (name, args, invokeSignal) =>
        runtime.invokeTool(role.sessionId, name, args, invokeSignal),
    })
    role.bridge = runtime.bridge
    role.bridgeToken = token.token
  }
  const stateDir = join(runtime.stateRoot, role.sessionId)
  role.stateDir = stateDir
  // Set before the start settles, so an interrupt or close that lands during the start reaches its process.
  role.roles = runtime.roles
  // Made with its owner recorded, so a later engine can tell this directory from one a dead engine left.
  await makeOwnedStateDirectory(stateDir)
  const spec: RoleSpec = {
    sessionId: role.sessionId,
    title: role.title,
    cwd: role.confinement.checkout,
    pin: role.pin,
    rules: role.rules,
    env,
    stateDir,
    confinement: role.confinement,
    bridge: { url: role.bridge.url, token: role.bridgeToken },
    maskPaths: runtime.protectedPaths,
  }
  await runtime.roles.start(spec, signal)
  const started = runtime.roles.process(role.sessionId)
  if (started === undefined) {
    throw refusal("a role session exited while it started")
  }
  return started
}

/** Waits a bounded grace for a running or starting turn to settle, then refuses while it still runs. */
export async function settleRunningTurn(role: RoleSession): Promise<void> {
  await settleStartingTurn(role)
  const running = runningTurn(role)
  if (running === undefined) {
    return
  }
  try {
    await running.process.awaitTurn(running.admission.id, AbortSignal.timeout(ROLE_CLOSE_GRACE_MS))
  } catch (error) {
    // A turn that ended meanwhile (its process exited) no longer blocks the stop.
    if (runningTurn(role) !== undefined) {
      throw new Error(asRefusal(STILL_RUNNING_REFUSAL), { cause: error })
    }
  }
}

/** Ends the role's live process without a restart, closing it within the close grace. */
export function closeLiveProcesses(role: RoleSession): Promise<void> {
  if (role.roles === undefined) {
    return Promise.resolve()
  }
  return settleAll(
    [role.roles.end(role.sessionId)],
    `${ROLE_CLEANUP_LABEL} ${role.sessionId} close failed`,
  )
}

/** Deletes the role's state directory once its close succeeded; a failed close keeps the pid record a surviving process needs. */
export function removeStateDirectory(role: RoleSession, closed: boolean): Promise<void> {
  if (role.stateDir === undefined || !closed) {
    return Promise.resolve()
  }
  return rm(role.stateDir, { recursive: true, force: true })
}

/** Bound on a closing process and on a stop's wait for its running turn to settle. */
export const ROLE_CLOSE_GRACE_MS = 5000

/** Closes a role's live processes and drops its bridge registration, collecting every failure. */
export function closeRole(role: RoleSession): Promise<void> {
  return disposeInOrder(
    [
      // A turn still starting is cancelled first, so its start closes the process it was starting.
      () => {
        role.pending?.controller.abort()
        return role.pending?.settled ?? Promise.resolve()
      },
      () => closeLiveProcesses(role),
      () => {
        role.bridge?.unregister(role.sessionId)
        role.bridge = undefined
        role.bridgeToken = undefined
        return Promise.resolve()
      },
    ],
    `${ROLE_CLEANUP_LABEL} ${role.sessionId}`,
  )
}

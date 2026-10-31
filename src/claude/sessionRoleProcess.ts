/**
 * A role's process lifecycle in the Claude Code session API: starting its process through the supervisor, finding the live one, waiting out a running turn, closing its processes and removing its state directory.
 */

import { mkdir, rm } from "node:fs/promises"
import { join } from "node:path"
import { disposeInOrder, settleAll } from "../dispose.ts"
import { asRefusal } from "../errorMessage.ts"
import { PRIVATE_DIRECTORY_MODE } from "../fsPath.ts"
import { noop } from "../noop.ts"
import { ROLE_CLEANUP_LABEL, type RoleProcess, type RoleSpec } from "./roleContract.ts"
import { bridgeToolNamesOf } from "./roleRules.ts"
import { refusal } from "./sessionErrors.ts"
import type { ClaudeRoleRuntime, RoleSession } from "./sessionState.ts"
import { hasExited, runningTurn } from "./sessionTranscript.ts"

/**
 * The role's live process, or undefined when none is running. A process that just exited is awaited so
 * the supervisor's restart, if any, has run before the answer is read.
 */
async function liveProcess(
  runtime: ClaudeRoleRuntime,
  role: RoleSession,
): Promise<RoleProcess | undefined> {
  // A launch still starting, or a restart already launched after an exit, has no session id until its start
  // spawns, so every answer waits for the current start rather than returning a process that refuses turns.
  await runtime.roles.startSettled(role.sessionId)
  const current = runtime.roles.process(role.sessionId)
  if (current === undefined || !hasExited(current)) {
    return current
  }
  await current.exited.catch(noop)
  await runtime.roles.startSettled(role.sessionId)
  const relaunched = runtime.roles.process(role.sessionId)
  if (relaunched === undefined || hasExited(relaunched)) {
    return undefined
  }
  return relaunched
}

/**
 * Starts the role's process through the supervisor, or returns the live one. A start the supervisor
 * refuses or fails leaves no process behind, since the supervisor closes its own failed start.
 */
export async function ensureProcess(
  runtime: ClaudeRoleRuntime,
  role: RoleSession,
  env: Readonly<Record<string, string>>,
  signal: AbortSignal,
): Promise<RoleProcess> {
  const current = await liveProcess(runtime, role)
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
  await mkdir(stateDir, { recursive: true, mode: PRIVATE_DIRECTORY_MODE })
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
    throw refusal(`role session ${role.sessionId} exited while it started`)
  }
  return started
}

/** Waits a bounded grace for a running turn to settle, then refuses while it still runs. */
export async function settleRunningTurn(role: RoleSession): Promise<void> {
  const running = runningTurn(role)
  if (running === undefined) {
    return
  }
  try {
    await running.process.awaitTurn(running.admission.id, AbortSignal.timeout(ROLE_CLOSE_GRACE_MS))
  } catch (error) {
    // A turn that ended meanwhile (its process exited) no longer blocks the stop.
    if (runningTurn(role) !== undefined) {
      throw new Error(
        asRefusal(
          `role session ${role.sessionId} is still running its turn; interrupt it before clearing its environment`,
        ),
        { cause: error },
      )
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

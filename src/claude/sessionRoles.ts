/**
 * Role lifecycle of the Claude Code session API: reserving a role's checkout, starting and prompting its process, interrupting and closing it, and clearing or removing it.
 */

import { randomUUID } from "node:crypto"
import { mkdir, rm } from "node:fs/promises"
import { isAbsolute, join } from "node:path"
import { disposeInOrder, settleAll } from "../dispose.ts"
import { asRefusal, errorMessage } from "../errorMessage.ts"
import { PRIVATE_DIRECTORY_MODE } from "../fsPath.ts"
import { noop } from "../noop.ts"
import { type Confinement, roleConfinement } from "../roleConfinement.ts"
import type { SessionSpec } from "../sessionShapes.ts"
import { type PromptInput, SessionLostError } from "../sessions.ts"
import { ROLE_CLEANUP_LABEL, type RoleProcess, type RoleSpec } from "./roleContract.ts"
import { bridgeToolNamesOf, parseRules } from "./roleRules.ts"
import { refusal } from "./sessionErrors.ts"
import { claudeModelRefusal, parseClaudeModelReference } from "./sessionModel.ts"
import {
  type ClaudeRoleRuntime,
  type EnvironmentInput,
  isStringRecord,
  ownedRole,
  type RoleReservation,
  type RoleSession,
  requireTitle,
  type SessionContext,
} from "./sessionState.ts"
import { allEvents, hasExited, processesOf, runningTurn, turnEventOf } from "./sessionTranscript.ts"

async function confinementOf(directory: string): Promise<Confinement> {
  try {
    return await roleConfinement(directory)
  } catch (error) {
    throw new Error(
      asRefusal(`role checkout ${directory} is not a usable Git checkout: ${errorMessage(error)}`),
      { cause: error },
    )
  }
}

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
async function ensureProcess(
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
async function settleRunningTurn(role: RoleSession): Promise<void> {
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
function closeLiveProcesses(role: RoleSession): Promise<void> {
  if (role.roles === undefined) {
    return Promise.resolve()
  }
  return settleAll(
    [role.roles.end(role.sessionId)],
    `${ROLE_CLEANUP_LABEL} ${role.sessionId} close failed`,
  )
}

/** Deletes the role's state directory once its close succeeded; a failed close keeps the pid record a surviving process needs. */
function removeStateDirectory(role: RoleSession, closed: boolean): Promise<void> {
  if (role.stateDir === undefined || !closed) {
    return Promise.resolve()
  }
  return rm(role.stateDir, { recursive: true, force: true })
}

/** Bound on a closing process and on a stop's wait for its running turn to settle. */
export const ROLE_CLOSE_GRACE_MS = 5000

/** Validates a create input completely, so a refusal reserves nothing. */
export async function reserveRole(input: SessionSpec): Promise<RoleReservation> {
  const title = requireTitle(input.title)
  const directory: unknown = input.directory
  if (typeof directory !== "string" || !isAbsolute(directory)) {
    throw refusal("a role session's directory must be an absolute checkout directory")
  }
  if (typeof input.model !== "string") {
    throw refusal("a role session's model must be a <model>#<effort> reference")
  }
  const pin = parseClaudeModelReference(input.model)
  if (pin === undefined) {
    throw refusal(claudeModelRefusal(input.model, "a role session's model"))
  }
  // The same validator checks the rules when the role's flags are built, so a create accepts exactly what a prompt will.
  const rules = parseRules(input.rules)
  const confinement = await confinementOf(directory)
  return { title, checkout: directory, confinement, pin, rules }
}

/**
 * Admits one turn. A repeated admission of a confirmed id is a no-op, so a retry never resubmits
 * work; a new turn is refused while the role's last turn is still running, and needs the role's environment.
 */
export async function promptRole(
  runtime: ClaudeRoleRuntime,
  role: RoleSession,
  input: PromptInput,
  signal: AbortSignal,
): Promise<{ id: string }> {
  const admissionId = input.id ?? `msg_${randomUUID()}`
  if (role.admissions.some((admission) => admission.id === admissionId)) {
    return { id: admissionId }
  }
  if (runningTurn(role) !== undefined) {
    throw refusal(
      `role session ${role.sessionId} is still running a turn; prompt it after the turn settles`,
    )
  }
  const env = role.environment
  if (env === undefined) {
    throw refusal(
      `role session ${role.sessionId} has no environment; set it before prompting the role`,
    )
  }
  const process = await ensureProcess(runtime, role, env, signal)
  // A stop that landed while the process started cancels this prompt before its turn is written.
  if (signal.aborted) {
    throw signal.reason
  }
  const start = allEvents(role).length
  await process.send(admissionId, input.text, signal)
  role.admissions.push({ id: admissionId, text: input.text, start, process })
  return { id: admissionId }
}

/** Waits for the last admission's turn; a process that exits first loses the turn, which the core retries in a fresh session. */
export async function waitRole(role: RoleSession, signal: AbortSignal): Promise<void> {
  const admission = role.admissions.at(-1)
  if (admission === undefined) {
    return
  }
  const turn =
    turnEventOf(allEvents(role), admission.id) ??
    (await admission.process.awaitTurn(admission.id, signal))
  if (turn.lostToExit === true) {
    let cause = ""
    if (turn.error !== undefined) {
      cause = `: ${turn.error}`
    }
    throw new SessionLostError(
      asRefusal(`role session ${role.sessionId} exited before its turn finished${cause}`),
    )
  }
}

/**
 * Interrupts the live turn; a role with no live process has no turn to interrupt. A launch whose start
 * failed before its process was started has no session id and is no longer supervised, so it has no turn
 * either. A start still in flight stays supervised, so its interrupt reaches the process and is refused.
 */
export async function interruptRoleTurn(role: RoleSession, signal: AbortSignal): Promise<void> {
  const process = processesOf(role).at(-1)
  if (process === undefined || hasExited(process)) {
    return
  }
  if (process.sessionId === "" && role.roles?.process(role.sessionId) !== process) {
    return
  }
  await process.interrupt(signal)
}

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

export function setEnvironment(context: SessionContext, input: EnvironmentInput): void {
  const role = ownedRole(context, input.sessionID)
  if (input.checkout !== role.checkout) {
    throw refusal(
      `role session ${role.sessionId} is bound to ${role.checkout}; its environment cannot name ${input.checkout}`,
    )
  }
  if (!isStringRecord(input.variables)) {
    throw refusal(`role session ${role.sessionId} environment must map names to strings`)
  }
  role.environment = { ...input.variables }
}

/** Stops a role's processes, then drops its environment; a turn still running after the grace refuses. */
export async function clearRoleEnvironment(
  context: SessionContext,
  sessionId: string,
): Promise<void> {
  const role = context.roles.get(sessionId)
  if (role === undefined) {
    return
  }
  await settleRunningTurn(role)
  await disposeInOrder(
    [
      () => closeLiveProcesses(role),
      () => {
        role.environment = undefined
        return Promise.resolve()
      },
    ],
    `${ROLE_CLEANUP_LABEL} ${role.sessionId} environment`,
  )
}

/** Unmaps the role first, so no new call reaches it; its launch records and state go only once its close succeeded. */
export async function removeSession(context: SessionContext, sessionId: string): Promise<void> {
  const role = context.roles.get(sessionId)
  if (role === undefined) {
    return
  }
  context.roles.delete(sessionId)
  let closed = false
  await disposeInOrder(
    [
      async () => {
        await closeRole(role)
        closed = true
        role.roles?.forget(sessionId)
      },
      () => removeStateDirectory(role, closed),
    ],
    `${ROLE_CLEANUP_LABEL} ${role.sessionId} removal`,
  )
}

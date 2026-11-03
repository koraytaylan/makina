/**
 * Role operations of the Claude Code session API: reserving a role's checkout, prompting and waiting on its turns, interrupting it, and setting, clearing or removing its environment. Its process lifecycle lives in sessionRoleProcess.ts.
 */

import { randomUUID } from "node:crypto"
import { isAbsolute } from "node:path"
import { disposeInOrder } from "../dispose.ts"
import { asRefusal, errorMessage } from "../errorMessage.ts"
import { type Confinement, roleConfinement } from "../roleConfinement.ts"
import type { SessionSpec } from "../sessionShapes.ts"
import { type PromptInput, SessionLostError } from "../sessions.ts"
import { ROLE_CLEANUP_LABEL } from "./roleContract.ts"
import { parseRules } from "./roleRules.ts"
import { refusal } from "./sessionErrors.ts"
import {
  claudeModelRefusal,
  MODEL_EFFORT_SEPARATOR,
  parseClaudeModelReference,
} from "./sessionModel.ts"
import {
  closeLiveProcesses,
  closeRole,
  ensureProcess,
  removeStateDirectory,
  settleRunningTurn,
} from "./sessionRoleProcess.ts"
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

/** Validates a create input completely, so a refusal reserves nothing. */
export async function reserveRole(input: SessionSpec): Promise<RoleReservation> {
  const title = requireTitle(input.title)
  const directory: unknown = input.directory
  if (typeof directory !== "string" || !isAbsolute(directory)) {
    throw refusal("a role session's directory must be an absolute checkout directory")
  }
  if (typeof input.model !== "string") {
    throw refusal(
      `a role session's model must be a <model>${MODEL_EFFORT_SEPARATOR}<effort> reference`,
    )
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

/**
 * Unmaps the role while its close runs, so no new call reaches it. A failed close maps it back, so its
 * surviving process stays reachable by a retried removal; its launch records and state go only once its
 * close succeeded.
 */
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
        try {
          await closeRole(role)
        } catch (error) {
          context.roles.set(sessionId, role)
          throw error
        }
        closed = true
        role.roles?.forget(sessionId)
      },
      () => removeStateDirectory(role, closed),
    ],
    `${ROLE_CLEANUP_LABEL} ${role.sessionId} removal`,
  )
}

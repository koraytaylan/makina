/**
 * Role operations of the Claude Code session API: reserving a role's checkout, prompting and waiting on its turns, interrupting it, and setting, clearing or removing its environment. Its process lifecycle lives in sessionRoleProcess.ts.
 */

import { randomUUID } from "node:crypto"
import { isAbsolute } from "node:path"
import { disposeInOrder } from "@makina/core/dispose.ts"
import { asRefusal, errorMessage } from "@makina/core/errorMessage.ts"
import { type Confinement, roleConfinement } from "@makina/core/roleConfinement.ts"
import { SessionLostError } from "@makina/core/sessionLostError.ts"
import type { SessionSpec } from "@makina/core/sessionShapes.ts"
import type { PromptInput } from "@makina/core/sessions.ts"
import { ROLE_CLEANUP_LABEL, type RoleProcess } from "./roleContract.ts"
import { parseRules } from "./roleRules.ts"
import { recordRunEvent } from "./runEvents.ts"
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
  ADMISSION_START_WAIT_MS,
  admitStartingTurn,
  awaitPendingStart,
  cancelPendingStart,
  dropFailedStart,
  startingTurn,
} from "./sessionRoleStart.ts"
import {
  type EnvironmentInput,
  isStringRecord,
  ownedRole,
  type ProcessRoleRuntime,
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
 * The role's process when it passed its whole start and has not exited, read without waiting on a start or a
 * restart; a process still in its handshake is not started, so a turn never reaches it before its checks pass.
 */
function startedProcess(runtime: ProcessRoleRuntime, role: RoleSession): RoleProcess | undefined {
  const process = runtime.roles.startedProcess(role.sessionId)
  if (process === undefined || hasExited(process)) {
    return
  }
  return process
}

/** The refusal of a turn while the role's last one still runs or starts. */
export const TURN_RUNNING_REFUSAL =
  "a role session is still running a turn; prompt it after the turn settles"
/** The refusal of a turn before the role has its environment. */
export const NO_ENVIRONMENT_REFUSAL =
  "a role session has no environment; set it before prompting the role"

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
  return { title, checkout: directory, confinement, pin, rules, task: input.task }
}

/**
 * Admits one turn. A repeated admission of a confirmed or starting id is a no-op, so a retry never resubmits
 * work; a new turn is refused while the role's last turn is still running or starting, and needs the role's
 * environment. A role with a live process is sent the turn at once; otherwise its process starts, and a start
 * slower than the admission window keeps running behind the admitted turn (sessionRoleStart.ts).
 */
export async function promptRole(
  runtime: ProcessRoleRuntime,
  role: RoleSession,
  input: PromptInput,
  signal: AbortSignal,
): Promise<{ id: string }> {
  const admissionId = input.id ?? `msg_${randomUUID()}`
  if (
    role.admissions.some((admission) => admission.id === admissionId) ||
    startingTurn(role)?.id === admissionId
  ) {
    return { id: admissionId }
  }
  if (runningTurn(role) !== undefined || startingTurn(role) !== undefined) {
    throw refusal(TURN_RUNNING_REFUSAL)
  }
  const env = role.environment
  if (env === undefined) {
    throw refusal(NO_ENVIRONMENT_REFUSAL)
  }
  // A failed start no wait read belongs to a turn the core abandoned; it must never fail this one.
  dropFailedStart(role)
  const process = startedProcess(runtime, role)
  if (process === undefined) {
    // No started process: a first start, or a restart still in flight, runs under the admission window.
    await admitStartingTurn(
      role,
      {
        id: admissionId,
        windowMs: runtime.admissionStartWaitMs ?? ADMISSION_START_WAIT_MS,
        launch: async (pending, startSignal) => {
          const started = await ensureProcess(runtime, role, env, startSignal)
          startSignal.throwIfAborted()
          const start = allEvents(role).length
          pending.sending = true
          await started.send(admissionId, input.text, startSignal)
          role.admissions.push({ id: admissionId, text: input.text, start, process: started })
        },
      },
      signal,
    )
    return { id: admissionId }
  }
  const start = allEvents(role).length
  await process.send(admissionId, input.text, signal)
  role.admissions.push({ id: admissionId, text: input.text, start, process })
  return { id: admissionId }
}

/**
 * Waits for the last admission's turn, starting with its process's start when the turn was admitted while the
 * process started; a process that exits first, or fails to start, loses the turn, which the core retries in a
 * fresh session.
 */
export async function waitRole(role: RoleSession, signal: AbortSignal): Promise<void> {
  recordRunEvent("Waiting for a role's turn to finish.")
  await awaitPendingStart(role, signal)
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
    throw new SessionLostError(asRefusal(`a role session exited before its turn finished${cause}`))
  }
}

/**
 * Interrupts the live turn; a role with no live process has no turn to interrupt. A launch that has not passed its
 * whole start (a start still in flight or in its handshake, a restart, a start that failed, a closing role) has no
 * turn either, since a turn is only sent to a started process, so it is not interrupted. A turn admitted while its
 * process starts has nothing to interrupt yet: its start is cancelled instead, and the turn reports as interrupted;
 * once its process started and the turn is being sent, the process is interrupted as for any sent turn.
 */
export async function interruptRoleTurn(role: RoleSession, signal: AbortSignal): Promise<void> {
  recordRunEvent("Interrupting a role's turn.")
  if (cancelPendingStart(role)) {
    return
  }
  const process = processesOf(role).at(-1)
  if (process === undefined || hasExited(process)) {
    return
  }
  if (role.roles?.startedProcess(role.sessionId) !== process) {
    return
  }
  await process.interrupt(signal)
}

export function setEnvironment(context: SessionContext, input: EnvironmentInput): void {
  const role = ownedRole(context, input.sessionID)
  if (input.checkout !== role.checkout) {
    throw refusal(
      `a role session is bound to ${role.checkout}; its environment cannot name ${input.checkout}`,
    )
  }
  if (!isStringRecord(input.variables)) {
    throw refusal(`a role session's environment must map names to strings`)
  }
  role.environment = { ...input.variables }
}

/**
 * Stops a role's processes, then drops its environment and, once its close succeeded, its state directory; a turn
 * still running after the grace refuses. The role stays mapped, with its transcript.
 */
export async function clearRoleEnvironment(
  context: SessionContext,
  sessionId: string,
): Promise<void> {
  recordRunEvent("Clearing a role's environment.")
  const role = context.roles.get(sessionId)
  if (role === undefined) {
    return
  }
  await settleRunningTurn(role)
  let closed = false
  await disposeInOrder(
    [
      async () => {
        await closeLiveProcesses(role)
        closed = true
      },
      () => {
        role.environment = undefined
        return Promise.resolve()
      },
      () => removeStateDirectory(role, closed),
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
  recordRunEvent("Removing a role session.")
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

/**
 * SessionApi of the Claude Code engine. A role session is reserved at create and started lazily by its
 * prompt, in its checkout, by the way of running roles the engine bound (a background subagent, or a
 * headless `claude -p` process under the revert setting). The main session's transcript is not readable
 * by the engine, so its facts come from the mod and its prompts and notices are published to the bridge producer.
 */

import { randomUUID } from "node:crypto"
import { settleAll } from "@makina/core/dispose.ts"
import { createKeyedSerializer } from "@makina/core/sequential.ts"
import type { SessionInfo, SessionSpec, TranscriptMessage } from "@makina/core/sessionShapes.ts"
import {
  HOST_REQUEST_TIMEOUT_MS,
  type PromptInput,
  type SessionApi,
} from "@makina/core/sessions.ts"
import { encodedByteLength } from "./bridgeGuards.ts"
import { MAX_PAYLOAD_BYTES } from "./bridgeProtocol.ts"
import { deliverMainPrompt, deliverNotice, type PublishToMod } from "./mainSessionDelivery.ts"
import { type MainSessionFacts, ROLE_CLEANUP_LABEL } from "./roleContract.ts"
import { attempt, notThisSession, refusal } from "./sessionErrors.ts"
import {
  CLAUDE_MODEL_GRAMMAR,
  formatModel,
  MODEL_EFFORT_SEPARATOR,
  parseClaudeModelReference,
} from "./sessionModel.ts"
import { reserveRole, setEnvironment } from "./sessionRoles.ts"
import { boundAgentDriver, boundRuntime, mainFacts, PROCESS_DRIVER } from "./sessionRuntime.ts"
import {
  type ClaudeSessionConfig,
  type ClaudeSessionHost,
  ownedRole,
  type RoleDriver,
  type RoleSession,
  requireTitle,
  type SessionContext,
} from "./sessionState.ts"

function hasAttachments(input: PromptInput): boolean {
  return (input.files?.length ?? 0) + (input.skills?.length ?? 0) + (input.agents?.length ?? 0) > 0
}

/** The main session's model as `<model>#<effort>`, or undefined when the mod's facts do not form a valid reference. */
function mainModel(facts: MainSessionFacts | undefined): string | undefined {
  if (facts?.model === undefined || facts.effort === undefined) {
    return undefined
  }
  const pin = parseClaudeModelReference(`${facts.model}${MODEL_EFFORT_SEPARATOR}${facts.effort}`)
  if (pin === undefined) {
    return undefined
  }
  return formatModel(pin)
}

/**
 * Queues one payload for the mod through the bound runtime, refusing a payload over the bridge bound
 * before it reaches the queue.
 */
const publishToMod: PublishToMod = (payload, label) => {
  const bytes = encodedByteLength(payload)
  if (bytes > MAX_PAYLOAD_BYTES) {
    throw refusal(`${label} is ${bytes} bytes, over the ${MAX_PAYLOAD_BYTES} byte payload limit`)
  }
  boundRuntime().publish(payload)
}

function isMainSession(context: SessionContext, sessionId: string): boolean {
  return context.config.sessionId !== undefined && sessionId === context.config.sessionId
}

function mainTranscriptRefusal(method: string): Error {
  return refusal(
    `the main session's ${method} is not readable by Claude Code; only role sessions are prompted and read`,
  )
}

async function createSession(context: SessionContext, input: SessionSpec): Promise<{ id: string }> {
  const reservation = await reserveRole(input)
  const sessionId = randomUUID()
  context.roles.set(sessionId, {
    ...reservation,
    sessionId,
    driver: boundAgentDriver() ?? PROCESS_DRIVER,
    agent: undefined,
    environment: undefined,
    bridge: undefined,
    bridgeToken: undefined,
    stateDir: undefined,
    roles: undefined,
    admissions: [],
    pending: undefined,
  })
  return { id: sessionId }
}

function getSession(context: SessionContext, sessionId: string): SessionInfo {
  if (isMainSession(context, sessionId)) {
    return {
      id: sessionId,
      directory: context.config.projectDir,
      model: mainModel(mainFacts()),
    }
  }
  const role = ownedRole(context, sessionId)
  return { id: role.sessionId, directory: role.checkout, model: formatModel(role.pin) }
}

/** Accepts a move only to the checkout the role was bound to at create; nothing moves. */
function moveSession(context: SessionContext, sessionId: string, directory: string): void {
  if (isMainSession(context, sessionId)) {
    throw refusal("the main session is not moved by Claude Code")
  }
  const role = ownedRole(context, sessionId)
  if (directory !== role.checkout) {
    throw refusal(
      `a role session is bound to ${role.checkout} at create and cannot move to ${directory}`,
    )
  }
}

/** The caller's signal, or the host request bound when the caller gave none. */
function hostRequestSignal(signal: AbortSignal | undefined): AbortSignal {
  return signal ?? AbortSignal.timeout(HOST_REQUEST_TIMEOUT_MS)
}

function promptSession(
  context: SessionContext,
  input: PromptInput,
  signal: AbortSignal | undefined,
): Promise<{ id: string } | undefined> {
  if (hasAttachments(input)) {
    throw refusal("Claude Code does not forward prompt attachments")
  }
  if (isMainSession(context, input.sessionID)) {
    deliverMainPrompt(input.text, publishToMod)
    return Promise.resolve(undefined)
  }
  const role = ownedRole(context, input.sessionID)
  // Queued behind a remove or an environment clear, the prompt re-checks ownership and its signal
  // before it can start a process, so a removed role is never revived.
  return context.serial.run(role.sessionId, () => {
    if (context.roles.get(role.sessionId) !== role) {
      return Promise.reject(notThisSession())
    }
    const promptSignal = hostRequestSignal(signal)
    if (promptSignal.aborted) {
      return Promise.reject(refusal("prompt to a role session was aborted before it was sent"))
    }
    return role.driver.prompt(role, input, promptSignal)
  })
}

function notifySession(
  context: SessionContext,
  input: Parameters<NonNullable<SessionApi["synthetic"]>>[0],
): void {
  if (!(isMainSession(context, input.sessionID) || context.roles.has(input.sessionID))) {
    throw notThisSession()
  }
  deliverNotice(input, publishToMod)
}

function waitSession(
  context: SessionContext,
  sessionId: string,
  signal: AbortSignal | undefined,
): Promise<void> {
  if (isMainSession(context, sessionId)) {
    throw mainTranscriptRefusal("turn")
  }
  const role = ownedRole(context, sessionId)
  return role.driver.wait(role, hostRequestSignal(signal))
}

function contextSession(context: SessionContext, sessionId: string): TranscriptMessage[] {
  if (isMainSession(context, sessionId)) {
    throw mainTranscriptRefusal("transcript")
  }
  const role = ownedRole(context, sessionId)
  return role.driver.transcript(role)
}

function activitySession(
  context: SessionContext,
  sessionId: string,
  signal?: AbortSignal,
): string | number | undefined | Promise<string | number | undefined> {
  signal?.throwIfAborted()
  if (isMainSession(context, sessionId)) {
    return undefined
  }
  const role = ownedRole(context, sessionId)
  return role.driver.activity?.(role, signal)
}

function interruptSessionApi(
  context: SessionContext,
  sessionId: string,
  signal: AbortSignal | undefined,
): Promise<void> {
  if (isMainSession(context, sessionId)) {
    throw refusal("the main session's turn is interrupted through the mod, not Claude Code")
  }
  const role = ownedRole(context, sessionId)
  return role.driver.interrupt(role, hostRequestSignal(signal))
}

/** The driver of a role, or the one a removal of an unknown role finds nothing with. */
function driverOf(context: SessionContext, sessionId: string): RoleDriver {
  return context.roles.get(sessionId)?.driver ?? PROCESS_DRIVER
}

/** The ids of every turn admitted to a role, whichever way it runs. */
function admittedIds(role: RoleSession): readonly string[] {
  return [...role.admissions, ...(role.agent?.turns ?? [])].map((turn) => turn.id)
}

/** Builds the SessionApi for one engine instance; the process-wide role runtime is read at each call. */
function createClaudeSessionApi(config: ClaudeSessionConfig): ClaudeSessionHost {
  const context: SessionContext = {
    config,
    roles: new Map<string, RoleSession>(),
    serial: createKeyedSerializer(),
  }
  const api: ClaudeSessionApi = {
    bindsCheckoutAtCreate: true,
    modelGrammar: CLAUDE_MODEL_GRAMMAR,
    create: (input) => attempt(() => createSession(context, input)),
    get: ({ sessionID }) => attempt(() => getSession(context, sessionID)),
    update: ({ sessionID, title }) =>
      attempt(() => {
        ownedRole(context, sessionID).title = requireTitle(title)
      }),
    move: ({ sessionID, directory }) => attempt(() => moveSession(context, sessionID, directory)),
    environment: (input) => attempt(() => setEnvironment(context, input)),
    clearEnvironment: ({ sessionID }) =>
      context.serial.run(sessionID, () =>
        driverOf(context, sessionID).clearEnvironment(context, sessionID),
      ),
    remove: ({ sessionID }) =>
      context.serial.run(sessionID, () => driverOf(context, sessionID).remove(context, sessionID)),
    prompt: (input, options) => attempt(() => promptSession(context, input, options?.signal)),
    wait: ({ sessionID }, options) =>
      attempt(() => waitSession(context, sessionID, options?.signal)),
    context: ({ sessionID }) => attempt(() => contextSession(context, sessionID)),
    activity: ({ sessionID }, options) =>
      attempt(() => activitySession(context, sessionID, options?.signal)),
    synthetic: (input) => attempt(() => notifySession(context, input)),
    interrupt: ({ sessionID }, options) =>
      attempt(() => interruptSessionApi(context, sessionID, options?.signal)),
    ownsCompactedTurn: ({ sessionID, promptID }) => {
      const role = context.roles.get(sessionID)
      if (role === undefined || role.agent?.foreignTurns) {
        return false
      }
      const admitted = admittedIds(role)
      return admitted.length === 1 && admitted[0] === promptID
    },
    foreignAdmission: ({ sessionID, promptID }) => {
      const role = context.roles.get(sessionID)
      if (role === undefined) {
        return false
      }
      return (role.agent?.foreignTurns ?? 0) > 0 || admittedIds(role).some((id) => id !== promptID)
    },
  }
  return {
    api,
    dispose: () => {
      const owned = [...context.roles.values()]
      context.roles.clear()
      return settleAll(
        owned.map((role) => role.driver.unload(role)),
        `${ROLE_CLEANUP_LABEL} unload failed`,
      )
    },
  }
}

/** The SessionApi this engine serves; roles are bound to their checkout at create. */
export type ClaudeSessionApi = SessionApi & { readonly bindsCheckoutAtCreate: true }

export { createClaudeSessionApi, publishToMod }

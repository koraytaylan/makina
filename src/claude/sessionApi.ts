/**
 * SessionApi of the Claude Code engine. A role session is a headless `claude -p` process that the
 * engine starts lazily in its reserved checkout and drives over stream-json; its tools reach the
 * core through the bridge. The main session's transcript is not readable by the engine, so its
 * facts come from the mod and its prompts and notices are published to the bridge producer.
 */

import { randomUUID } from "node:crypto"
import { settleAll } from "../dispose.ts"
import { excerpt } from "../excerpt.ts"
import { reloadSafeRegistry } from "../hostRegistry.ts"
import { createKeyedSerializer } from "../sequential.ts"
import type { SessionInfo, SessionSpec, TranscriptMessage } from "../sessionShapes.ts"
import { HOST_REQUEST_TIMEOUT_MS, type PromptInput, type SessionApi } from "../sessions.ts"
import { encodedByteLength } from "./bridgeGuards.ts"
import { MAX_PAYLOAD_BYTES } from "./bridgeProtocol.ts"
import type { HostRequestPayload } from "./bridgeRequests.ts"
import { type MainSessionFacts, ROLE_CLEANUP_LABEL } from "./roleContract.ts"
import { attempt, notThisSession, refusal } from "./sessionErrors.ts"
import {
  CLAUDE_MODEL_GRAMMAR,
  formatModel,
  MODEL_EFFORT_SEPARATOR,
  parseClaudeModelReference,
} from "./sessionModel.ts"
import { closeRole, removeStateDirectory } from "./sessionRoleProcess.ts"
import {
  clearRoleEnvironment,
  interruptRoleTurn,
  promptRole,
  removeSession,
  reserveRole,
  setEnvironment,
  waitRole,
} from "./sessionRoles.ts"
import {
  type ClaudeRoleRuntime,
  type ClaudeSessionConfig,
  type ClaudeSessionHost,
  ownedRole,
  type RoleSession,
  requireTitle,
  type SessionContext,
} from "./sessionState.ts"
import { roleTranscript } from "./sessionTranscript.ts"

interface RoleRuntimeRegistry {
  runtime: ClaudeRoleRuntime | undefined
}

function runtimeRegistry(): RoleRuntimeRegistry {
  return reloadSafeRegistry<RoleRuntimeRegistry>("claude-role-runtime", () => ({
    runtime: undefined,
  }))
}

/**
 * Binds the role runtime the session methods drive. The returned function unbinds it, but only while
 * it is still the bound runtime, so an unload never unbinds a successor.
 */
function bindClaudeRoleRuntime(runtime: ClaudeRoleRuntime): () => void {
  const registry = runtimeRegistry()
  registry.runtime = runtime
  return () => {
    if (registry.runtime === runtime) {
      registry.runtime = undefined
    }
  }
}

function boundRuntime(): ClaudeRoleRuntime {
  const { runtime } = runtimeRegistry()
  if (runtime === undefined) {
    throw refusal("the Claude Code role runtime is not running, so role sessions cannot be driven")
  }
  return runtime
}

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
 * Shortens text the mod will show or submit until its payload of `kind` fits the bridge bound. Over-limit
 * text keeps its head and tail around an omission marker; the limit shrinks by the encoded-to-characters
 * ratio, since JSON escaping can make the payload larger than its character count.
 */
function fitPayloadText(kind: "report" | "notice", text: string): string {
  let limit = text.length
  let fitted = text
  let bytes = encodedByteLength({ kind, text: fitted })
  while (bytes > MAX_PAYLOAD_BYTES) {
    limit = Math.min(limit - 1, Math.floor((limit * MAX_PAYLOAD_BYTES) / bytes))
    fitted = excerpt(text, limit)
    bytes = encodedByteLength({ kind, text: fitted })
  }
  return fitted
}

/** Queues one payload, refusing a payload over the bridge bound before it reaches the queue. */
function publishPayload(payload: HostRequestPayload, label: string): void {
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
      model: mainModel(runtimeRegistry().runtime?.mainFacts()),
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
    // The mod submits a report as a prompt: it starts a turn when the chat is idle and queues otherwise.
    publishPayload(
      { kind: "report", text: fitPayloadText("report", input.text) },
      "the main session prompt",
    )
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
    return promptRole(boundRuntime(), role, input, promptSignal)
  })
}

function notifySession(
  context: SessionContext,
  input: Parameters<NonNullable<SessionApi["synthetic"]>>[0],
): void {
  if (!(isMainSession(context, input.sessionID) || context.roles.has(input.sessionID))) {
    throw notThisSession()
  }
  // The mod shows a notice on the transcript and as a toast; it starts no model turn. The description
  // is the text a person reads, so the model-facing frame stays out of the transcript.
  const shown = input.description ?? input.text
  publishPayload({ kind: "notice", text: fitPayloadText("notice", shown) }, "the notice")
}

function waitSession(
  context: SessionContext,
  sessionId: string,
  signal: AbortSignal | undefined,
): Promise<void> {
  if (isMainSession(context, sessionId)) {
    throw mainTranscriptRefusal("turn")
  }
  return waitRole(ownedRole(context, sessionId), hostRequestSignal(signal))
}

function contextSession(context: SessionContext, sessionId: string): TranscriptMessage[] {
  if (isMainSession(context, sessionId)) {
    throw mainTranscriptRefusal("transcript")
  }
  return roleTranscript(ownedRole(context, sessionId))
}

function interruptSessionApi(
  context: SessionContext,
  sessionId: string,
  signal: AbortSignal | undefined,
): Promise<void> {
  if (isMainSession(context, sessionId)) {
    throw refusal("the main session's turn is interrupted through the mod, not Claude Code")
  }
  return interruptRoleTurn(ownedRole(context, sessionId), hostRequestSignal(signal))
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
      context.serial.run(sessionID, () => clearRoleEnvironment(context, sessionID)),
    remove: ({ sessionID }) =>
      context.serial.run(sessionID, () => removeSession(context, sessionID)),
    prompt: (input, options) => attempt(() => promptSession(context, input, options?.signal)),
    wait: ({ sessionID }, options) =>
      attempt(() => waitSession(context, sessionID, options?.signal)),
    context: ({ sessionID }) => attempt(() => contextSession(context, sessionID)),
    synthetic: (input) => attempt(() => notifySession(context, input)),
    interrupt: ({ sessionID }, options) =>
      attempt(() => interruptSessionApi(context, sessionID, options?.signal)),
    ownsCompactedTurn: ({ sessionID, promptID }) => {
      const role = context.roles.get(sessionID)
      return (
        role !== undefined && role.admissions.length === 1 && role.admissions[0]?.id === promptID
      )
    },
    foreignAdmission: ({ sessionID, promptID }) =>
      context.roles.get(sessionID)?.admissions.some((admission) => admission.id !== promptID) ??
      false,
  }
  return {
    api,
    dispose: () => {
      const owned = [...context.roles.values()]
      context.roles.clear()
      return settleAll(owned.map(closeAndRemoveRole), `${ROLE_CLEANUP_LABEL} unload failed`)
    },
  }
}

/** Closes a role at unload and removes its state directory once the close succeeded, as a removal does. */
async function closeAndRemoveRole(role: RoleSession): Promise<void> {
  await closeRole(role)
  await removeStateDirectory(role, true)
}

/** The SessionApi this engine serves; roles are bound to their checkout at create. */
export type ClaudeSessionApi = SessionApi & { readonly bindsCheckoutAtCreate: true }

export { bindClaudeRoleRuntime, createClaudeSessionApi }

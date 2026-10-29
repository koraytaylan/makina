/**
 * SessionApi of the Claude Code engine. A role session is a headless `claude -p` process that the
 * engine starts lazily in its reserved checkout and drives over stream-json; its tools reach the
 * core through the bridge. The main session's transcript is not readable by the engine, so its
 * facts come from the mod and its prompts and notices are published to the bridge producer.
 */

import { randomUUID } from "node:crypto"
import { mkdir, rm } from "node:fs/promises"
import { isAbsolute, join } from "node:path"
import { disposeInOrder, settleAll } from "../dispose.ts"
import { asRefusal, errorMessage } from "../errorMessage.ts"
import { excerpt } from "../excerpt.ts"
import { PRIVATE_DIRECTORY_MODE } from "../fsPath.ts"
import { reloadSafeRegistry } from "../hostRegistry.ts"
import { noop } from "../noop.ts"
import { isPlainRecord } from "../record.ts"
import { type Confinement, roleConfinement } from "../roleConfinement.ts"
import { createKeyedSerializer } from "../sequential.ts"
import type { ModelGrammar, SessionInfo, SessionSpec, TranscriptMessage } from "../sessionShapes.ts"
import {
  HOST_REQUEST_TIMEOUT_MS,
  type PromptInput,
  type SessionApi,
  SessionLostError,
} from "../sessions.ts"
import { totalTokens } from "../tokenUsage.ts"
import type { PermissionRule } from "../types.ts"
import { encodedByteLength, MAX_PAYLOAD_BYTES } from "./bridgeProtocol.ts"
import type { HostRequestPayload } from "./bridgeRequests.ts"
import type { McpToolCallResult } from "./contract.ts"
import {
  CLAUDE_EFFORT_LEVELS,
  type ClaudeEffort,
  type ClaudePin,
  CONTEXT_WINDOW_SUFFIX,
  type MainSessionFacts,
  type RoleBridge,
  type RoleEvent,
  type RoleProcess,
  type RoleSpec,
} from "./roleContract.ts"
import type { RoleSupervisor } from "./roleProcesses.ts"
import { bridgeToolNamesOf } from "./roleRules.ts"

/** Longest `<model>#<effort>` reference the grammar accepts or echoes in a refusal. */
const CLAUDE_MODEL_REFERENCE_MAX_CHARS = 96

/** Claude model aliases and full ids, with the optional one-million-token context suffix. */
/** The context suffix as a pattern: every regex metacharacter escaped. */
const CONTEXT_WINDOW_PATTERN = CONTEXT_WINDOW_SUFFIX.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")
const CLAUDE_MODEL_PATTERN = new RegExp(
  `^(?:claude-[a-z0-9.-]+|opus|sonnet|haiku|fable)(?:${CONTEXT_WINDOW_PATTERN})?$`,
  "u",
)

/** Bound on a closing process and on a stop's wait for its running turn to settle. */
const ROLE_CLOSE_GRACE_MS = 5000

/** Names the owner in aggregated teardown failures. */
const ROLE_CLEANUP_LABEL = "claude role session"

/** Refusal for a session id this engine neither owns as its main session nor reserved as a role. */
const NOT_THIS_SESSION = "session is not this Claude Code session"

/** Suffix of the usage-only assistant message a turn without a reply carries its tokens on. */
const USAGE_MESSAGE_SUFFIX = ":usage"

/** Process-wide wiring of the role runtime: processes, bridge, tool routing and main-session facts. */
interface ClaudeRoleRuntime {
  /** Starts, ends and records every role process; the engine's single owner of role processes. */
  readonly roles: RoleSupervisor
  readonly bridge: RoleBridge
  /** Absolute parent of each role's private state directory, which holds its stream log and bridge token file. */
  readonly stateRoot: string
  /**
   * Absolute paths no role may read, write or reach through its shell: the state root, which holds
   * every role's bridge token and rules file, and the main session's bridge credential.
   */
  readonly protectedPaths: readonly string[]
  /** Runs one role-visible tool for the role session that called it. */
  readonly invokeTool: (
    sessionId: string,
    name: string,
    args: unknown,
    signal: AbortSignal,
  ) => Promise<McpToolCallResult>
  /** The main session's model and effort as the mod last reported them. */
  readonly mainFacts: () => MainSessionFacts | undefined
  /** Queues one payload for the mod's bridge poll; throws when the queue refuses it. */
  readonly publish: (payload: HostRequestPayload) => void
}

/** The main session this engine answers for and the directory it reports. */
interface ClaudeSessionConfig {
  /** The main session's id, or undefined when Claude provided none. */
  readonly sessionId: string | undefined
  /** The main session's directory, reported as its location. */
  readonly projectDir: string
}

/** The SessionApi plus the teardown the engine runs when its instance unloads. */
interface ClaudeSessionHost {
  readonly api: ClaudeSessionApi
  /** Closes every role process and drops its bridge registration; state directories stay for inspection. */
  readonly dispose: () => Promise<void>
}

/** The SessionApi this engine serves; roles are bound to their checkout at create. */
type ClaudeSessionApi = SessionApi & { readonly bindsCheckoutAtCreate: true }

interface Admission {
  readonly id: string
  readonly text: string
  /** Index in allEvents() of this turn's first event; the turn's events run to the next admission's start. */
  readonly start: number
  /** The process the turn was sent to; a restart after it exits leaves this turn with its process. */
  readonly process: RoleProcess
}

/** The validated fields a create reserves, before the role has any process or registration. */
interface RoleReservation {
  title: string
  /** The checkout exactly as the core named it; move and environment compare against it. */
  readonly checkout: string
  readonly confinement: Confinement
  readonly pin: ClaudePin
  readonly rules: readonly PermissionRule[]
}

interface RoleSession extends RoleReservation {
  readonly sessionId: string
  environment: Readonly<Record<string, string>> | undefined
  bridge: RoleBridge | undefined
  bridgeToken: string | undefined
  stateDir: string | undefined
  /** The supervisor that launched this role's processes, once one has started it. */
  roles: RoleSupervisor | undefined
  readonly admissions: Admission[]
}

type TurnEvent = Extract<RoleEvent, { kind: "turn" }>

function isEffortLevel(value: string): value is ClaudeEffort {
  return (CLAUDE_EFFORT_LEVELS as readonly string[]).includes(value)
}

/** Parses a `<model>#<effort>` reference, or undefined when the grammar rejects it. */
function parseClaudeModelReference(value: string): ClaudePin | undefined {
  if (value.length > CLAUDE_MODEL_REFERENCE_MAX_CHARS) {
    return undefined
  }
  const parts = value.split("#")
  if (parts.length !== 2) {
    return undefined
  }
  const [model = "", effort = ""] = parts
  if (!(CLAUDE_MODEL_PATTERN.test(model) && isEffortLevel(effort))) {
    return undefined
  }
  return { model, effort }
}

/** The refusal for a model reference outside the `<model>#<effort>` grammar, naming Claude. */
function claudeModelRefusal(value: string, role = "the model"): string {
  return asRefusal(
    `${role} "${excerpt(value, CLAUDE_MODEL_REFERENCE_MAX_CHARS)}" is not a Claude Code model reference; write it as <model>#<effort>, for example sonnet#high, with effort low, medium, high, xhigh or max`,
  )
}

/**
 * The Claude Code model grammar the core checks references through: `<model>#<effort>`, checked
 * locally against the pattern, never against a catalog.
 */
const CLAUDE_MODEL_GRAMMAR: ModelGrammar = {
  accepts: (reference) => parseClaudeModelReference(reference) !== undefined,
  invalid: (role, value) => claudeModelRefusal(value, role),
  unavailable: (role, value) =>
    asRefusal(
      `${role} "${excerpt(value, CLAUDE_MODEL_REFERENCE_MAX_CHARS)}" is not available to Claude Code`,
    ),
}

function formatModel(pin: ClaudePin): string {
  return `${pin.model}#${pin.effort}`
}

function refusal(message: string): Error {
  return new Error(asRefusal(message))
}

function notThisSession(): Error {
  return refusal(NOT_THIS_SESSION)
}

/** Runs `work` so that a synchronous throw settles as a rejection, like every SessionApi call. */
function attempt<T>(work: () => T | Promise<T>): Promise<T> {
  return new Promise<T>((resolve) => resolve(work()))
}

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

function requireTitle(value: unknown): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw refusal("a session title must be a non-empty string")
  }
  return value
}

function isPermissionRule(value: unknown): value is PermissionRule {
  return (
    isPlainRecord(value) &&
    typeof value.action === "string" &&
    typeof value.resource === "string" &&
    (value.effect === "allow" || value.effect === "deny")
  )
}

function isStringRecord(value: unknown): value is Record<string, string> {
  return isPlainRecord(value) && Object.values(value).every((entry) => typeof entry === "string")
}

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
async function reserveRole(input: SessionSpec): Promise<RoleReservation> {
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
  if (!(Array.isArray(input.rules) && input.rules.every(isPermissionRule))) {
    throw refusal("a role session's rules must be a list of allow or deny rules")
  }
  const confinement = await confinementOf(directory)
  return { title, checkout: directory, confinement, pin, rules: input.rules }
}

function hasExited(process: RoleProcess): boolean {
  return process.events().some((event) => event.kind === "exit")
}

/** Every process the role has launched, oldest first; restarts keep their predecessors' events. */
function processesOf(role: RoleSession): readonly RoleProcess[] {
  return role.roles?.handles(role.sessionId) ?? []
}

function allEvents(role: RoleSession): RoleEvent[] {
  return processesOf(role).flatMap((process) => [...process.events()])
}

function turnEventOf(events: readonly RoleEvent[], admissionId: string): TurnEvent | undefined {
  return events.find(
    (event): event is TurnEvent => event.kind === "turn" && event.admissionId === admissionId,
  )
}

/** The last admission's turn with the live process running it; undefined when the role is idle or its process is gone. */
function runningTurn(
  role: RoleSession,
): { readonly admission: Admission; readonly process: RoleProcess } | undefined {
  const admission = role.admissions.at(-1)
  if (admission === undefined || hasExited(admission.process)) {
    return undefined
  }
  if (turnEventOf(allEvents(role), admission.id) !== undefined) {
    return undefined
  }
  return { admission, process: admission.process }
}

/** Maps the process's stop reason onto the finish reasons the core reads; an absent reason stays absent. */
function finishOf(stopReason: string | null): string | undefined {
  switch (stopReason) {
    case null:
      return undefined
    case "end_turn":
    case "stop_sequence":
      return "stop"
    case "max_tokens":
      return "length"
    case "tool_use":
      return "tool-calls"
    case "refusal":
      return "content-filter"
    default:
      return "unknown"
  }
}

/**
 * The transcript messages of one admission's events. A turn's tokens are carried once, on its last
 * assistant message, or on a usage-only assistant message when the turn produced none.
 */
function segmentMessages(admissionId: string, events: readonly RoleEvent[]): TranscriptMessage[] {
  const messages: TranscriptMessage[] = []
  for (const event of events) {
    if (event.kind === "assistant") {
      messages.push({
        type: "assistant",
        id: event.messageId,
        text: event.text,
        model: event.model,
        finish: finishOf(event.stopReason),
      })
    } else if (event.kind === "compaction") {
      messages.push({ type: "compaction", id: event.eventId, status: "completed" })
    } else if (event.kind === "turn") {
      if (event.admissionId !== admissionId) {
        throw new Error(
          `role turn ${event.admissionId} was reported inside the events of admission ${admissionId}`,
        )
      }
      attachTurnUsage(messages, admissionId, event)
      messages.push({ type: "idle", id: admissionId, outcome: event.outcome, error: event.error })
    }
  }
  return messages
}

function attachTurnUsage(
  messages: TranscriptMessage[],
  admissionId: string,
  turn: TurnEvent,
): void {
  if (totalTokens(turn.tokens) === 0) {
    return
  }
  const last = messages.findLastIndex((message) => message.type === "assistant")
  const target = messages[last]
  if (last !== -1 && target?.type === "assistant") {
    messages[last] = { ...target, tokens: turn.tokens }
    return
  }
  messages.push({
    type: "assistant",
    id: `${admissionId}${USAGE_MESSAGE_SUFFIX}`,
    text: "",
    finish: "error",
    error: turn.error,
    tokens: turn.tokens,
  })
}

/** The role's transcript: each admission's user message followed by its events, in admission order. */
function transcriptOf(role: RoleSession): TranscriptMessage[] {
  const events = allEvents(role)
  return role.admissions.flatMap((admission, index) => {
    const end = role.admissions[index + 1]?.start ?? events.length
    const user: TranscriptMessage = { type: "user", id: admission.id, text: admission.text }
    return [user, ...segmentMessages(admission.id, events.slice(admission.start, end))]
  })
}

function hasAttachments(input: PromptInput): boolean {
  return (input.files?.length ?? 0) + (input.skills?.length ?? 0) + (input.agents?.length ?? 0) > 0
}

/** The main session's model as `<model>#<effort>`, or undefined when the mod's facts do not form a valid reference. */
function mainModel(facts: MainSessionFacts | undefined): string | undefined {
  if (facts?.model === undefined || facts.effort === undefined) {
    return undefined
  }
  const pin = parseClaudeModelReference(`${facts.model}#${facts.effort}`)
  if (pin === undefined) {
    return undefined
  }
  return formatModel(pin)
}

/**
 * The role's live process, or undefined when none is running. A process that just exited is awaited so
 * the supervisor's restart, if any, has run before the answer is read.
 */
async function liveProcess(
  runtime: ClaudeRoleRuntime,
  role: RoleSession,
): Promise<RoleProcess | undefined> {
  const current = runtime.roles.process(role.sessionId)
  if (current === undefined || !hasExited(current)) {
    return current
  }
  await current.exited.catch(noop)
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
  role.roles = runtime.roles
  const started = runtime.roles.process(role.sessionId)
  if (started === undefined) {
    throw refusal(`role session ${role.sessionId} exited while it started`)
  }
  return started
}

/**
 * Admits one turn. A repeated admission of a confirmed id is a no-op, so a retry never resubmits
 * work; a new turn waits for the running one, and needs the role's environment.
 */
async function promptRole(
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
  const start = allEvents(role).length
  await process.send(admissionId, input.text)
  role.admissions.push({ id: admissionId, text: input.text, start, process })
  return { id: admissionId }
}

/** Waits for the last admission's turn; a process that exits first loses the turn, which the core retries in a fresh session. */
async function waitRole(role: RoleSession, signal: AbortSignal): Promise<void> {
  const admission = role.admissions.at(-1)
  if (admission === undefined) {
    return
  }
  if (turnEventOf(allEvents(role), admission.id) !== undefined) {
    return
  }
  await Promise.race([
    admission.process.awaitTurn(admission.id, signal),
    admission.process.exited.then(() => {
      throw new SessionLostError(
        asRefusal(`role session ${role.sessionId} exited before its turn finished`),
      )
    }),
  ])
}

/** Interrupts the live turn; a role with no live process has no turn to interrupt. */
async function interruptRole(role: RoleSession, signal: AbortSignal): Promise<void> {
  const process = processesOf(role).at(-1)
  if (process === undefined || hasExited(process)) {
    return
  }
  await process.interrupt(signal)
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

/** Closes a role's live processes and drops its bridge registration, collecting every failure. */
function closeRole(role: RoleSession): Promise<void> {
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

/** Queues one payload, refusing a payload over the bridge bound before it reaches the queue. */
function publishPayload(payload: HostRequestPayload, label: string): void {
  const bytes = encodedByteLength(payload)
  if (bytes > MAX_PAYLOAD_BYTES) {
    throw refusal(
      `${label} is ${bytes} bytes, over the ${MAX_PAYLOAD_BYTES} byte bridge payload bound`,
    )
  }
  boundRuntime().publish(payload)
}

/** Session-method state of one engine instance: its main session, its roles and their serializer. */
interface SessionContext {
  readonly config: ClaudeSessionConfig
  readonly roles: Map<string, RoleSession>
  readonly serial: ReturnType<typeof createKeyedSerializer>
}

function isMainSession(context: SessionContext, sessionId: string): boolean {
  return context.config.sessionId !== undefined && sessionId === context.config.sessionId
}

function ownedRole(context: SessionContext, sessionId: string): RoleSession {
  const role = context.roles.get(sessionId)
  if (role === undefined) {
    throw notThisSession()
  }
  return role
}

function mainTranscriptRefusal(method: string): Error {
  return refusal(
    `the main session's ${method} is not readable by the Claude Code engine; only role sessions are prompted and read`,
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
    throw refusal("the main session is not moved by the Claude Code engine")
  }
  const role = ownedRole(context, sessionId)
  if (directory !== role.checkout) {
    throw refusal(
      `role session ${role.sessionId} is bound to ${role.checkout} at create and cannot move to ${directory}`,
    )
  }
}

type EnvironmentInput = Parameters<NonNullable<SessionApi["environment"]>>[0]

function setEnvironment(context: SessionContext, input: EnvironmentInput): void {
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
async function clearRoleEnvironment(context: SessionContext, sessionId: string): Promise<void> {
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

/** Forgets the role first, so no new call reaches it, then closes it and deletes its state directory. */
async function removeSession(context: SessionContext, sessionId: string): Promise<void> {
  const role = context.roles.get(sessionId)
  if (role === undefined) {
    return
  }
  context.roles.delete(sessionId)
  await disposeInOrder(
    [
      () => closeRole(role),
      () => removeStateDirectory(role),
      () => {
        role.roles?.forget(sessionId)
        return Promise.resolve()
      },
    ],
    `${ROLE_CLEANUP_LABEL} ${role.sessionId} removal`,
  )
}

function removeStateDirectory(role: RoleSession): Promise<void> {
  if (role.stateDir === undefined) {
    return Promise.resolve()
  }
  return rm(role.stateDir, { recursive: true, force: true })
}

function promptSession(
  context: SessionContext,
  input: PromptInput,
  signal: AbortSignal | undefined,
): Promise<{ id: string } | undefined> {
  if (hasAttachments(input)) {
    throw refusal("the Claude Code engine does not forward prompt attachments")
  }
  if (isMainSession(context, input.sessionID)) {
    // The mod submits a report as a prompt: it starts a turn when the chat is idle and queues otherwise.
    publishPayload({ kind: "report", text: input.text }, "the main session prompt")
    return Promise.resolve(undefined)
  }
  const role = ownedRole(context, input.sessionID)
  // Queued behind a remove or an environment clear, the prompt re-checks ownership and its signal
  // before it can start a process, so a removed role is never revived.
  return context.serial.run(role.sessionId, () => {
    if (context.roles.get(role.sessionId) !== role) {
      return Promise.reject(notThisSession())
    }
    const promptSignal = signal ?? AbortSignal.timeout(HOST_REQUEST_TIMEOUT_MS)
    if (promptSignal.aborted) {
      return Promise.reject(
        refusal(`prompt to role session ${role.sessionId} was aborted before it was sent`),
      )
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
  // The mod shows a notice on the transcript and as a toast; it starts no model turn.
  publishPayload({ kind: "notice", text: input.text }, "the notice")
}

function waitSession(
  context: SessionContext,
  sessionId: string,
  signal: AbortSignal | undefined,
): Promise<void> {
  if (isMainSession(context, sessionId)) {
    throw mainTranscriptRefusal("turn")
  }
  return waitRole(
    ownedRole(context, sessionId),
    signal ?? AbortSignal.timeout(HOST_REQUEST_TIMEOUT_MS),
  )
}

function contextSession(context: SessionContext, sessionId: string): TranscriptMessage[] {
  if (isMainSession(context, sessionId)) {
    throw mainTranscriptRefusal("transcript")
  }
  return transcriptOf(ownedRole(context, sessionId))
}

function interruptSession(
  context: SessionContext,
  sessionId: string,
  signal: AbortSignal | undefined,
): Promise<void> {
  if (isMainSession(context, sessionId)) {
    throw refusal("the main session's turn is interrupted through the mod, not the engine")
  }
  return interruptRole(
    ownedRole(context, sessionId),
    signal ?? AbortSignal.timeout(HOST_REQUEST_TIMEOUT_MS),
  )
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
      attempt(() => interruptSession(context, sessionID, options?.signal)),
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
      return settleAll(owned.map(closeRole), `${ROLE_CLEANUP_LABEL} unload failed`)
    },
  }
}

export type { ClaudeRoleRuntime, ClaudeSessionApi, ClaudeSessionConfig, ClaudeSessionHost }
export {
  bindClaudeRoleRuntime,
  CLAUDE_MODEL_REFERENCE_MAX_CHARS,
  claudeModelRefusal,
  createClaudeSessionApi,
  parseClaudeModelReference,
  ROLE_CLOSE_GRACE_MS,
}

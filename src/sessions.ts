/**
 * Session helpers for orchestrator-owned commands and isolated factory roles.
 *
 * The chat-side contract of every makina command: planning uses the invoking
 * chat as orchestrator, repair uses a visible coordinator child, and the invoking
 * session coordinates factory control; implementation work runs in task-orchestrator children,
 * which delegate to nested role children pinned to a model override or the
 * main chat's selection.
 * Synthetic milestones do not wake the orchestrator, and completed children
 * retain their transcripts; the host-owned implement tool returns once the
 * background run is admitted, and the verified final report is later delivered
 * to the invoking conversation as a REPORT_FRAME relay prompt through
 * notifier().report.
 */

import { setTimeout as delay } from "node:timers/promises"
import { doublingBackoffMs } from "./backoff.ts"
import type { ModelRole } from "./config.ts"
import { appendDiagnostic } from "./diagnostics.ts"
import { errorMessage } from "./errorMessage.ts"
import { executionEnvironment } from "./execution.ts"
import {
  CHILD_SESSION_ID_KEY,
  PARENT_ID_KEY,
  PROMPT_ID_KEY,
  SESSION_ID_FIELD,
} from "./externalKeys.ts"
import { configuredModelRefusal } from "./feasibility.ts"
import { repositoryRoot } from "./git.ts"
import { checkoutOnlyVariables, confinesToCheckout, readableTreeRules } from "./roleCheckoutOnly.ts"
import { executionPathVariables } from "./runShell.ts"
import type { ModelGrammar, SessionInfo, SessionSpec, TranscriptMessage } from "./sessionShapes.ts"
import { newMessageTokens, type TokenTotals, totalTokens } from "./tokenUsage.ts"
import type { Gate, PermissionRule } from "./types.ts"
import { bindVerification, clearVerification } from "./verification.ts"

/** Host session capabilities used by commands and factory roles; no transport is assumed. */
interface SessionApi {
  /**
   * Create a session bound to `spec.directory` with its parent, rules and model. A host
   * without `move` must set `bindsCheckoutAtCreate`, so the create itself places the session.
   */
  create: (input: SessionSpec, options?: { signal?: AbortSignal }) => Promise<{ id: string }>
  /** Read the session facts core uses: its id, bound directory and model reference. */
  get: (
    input: { [SESSION_ID_FIELD]: string },
    options?: { signal?: AbortSignal },
  ) => Promise<SessionInfo>
  /** The host's model grammar: local syntax checks for role and main-chat model references. */
  readonly modelGrammar: ModelGrammar
  /** Whether `create` binds the session to its directory, so no `move` is needed to place it. */
  readonly bindsCheckoutAtCreate?: boolean
  /** Keep task slugs and current stages visible in the host's subagent list. */
  update?: (
    input: { [SESSION_ID_FIELD]: string; title: string },
    options?: { signal?: AbortSignal },
  ) => Promise<unknown>
  /** Linked children inherit the parent location; move them before admitting work. */
  move?: (
    input: { [SESSION_ID_FIELD]: string; directory: string; delivery?: "steer" | "queue" },
    options?: { signal?: AbortSignal },
  ) => Promise<unknown>
  /** Adapter-provided capability; no host session API is assumed to have it. */
  environment?: (
    /**
     * `checkout` is the role's own checkout, the one part of the repository it may write; `checkoutOnly`
     * (see confinesToCheckout) confines its reads there too.
     */
    input: {
      [SESSION_ID_FIELD]: string
      variables: Record<string, string>
      checkout: string
      checkoutOnly?: boolean
    },
    options?: { signal?: AbortSignal },
  ) => Promise<unknown>
  /** Remove the adapter's variables only after the role has stopped. */
  clearEnvironment?: (input: { [SESSION_ID_FIELD]: string }) => Promise<void>
  /**
   * Delete a child role session whose setup failed (see discardFailedRoleSession);
   * finished roles are retained for inspection (see finishRoleSession).
   */
  remove: (
    input: { [SESSION_ID_FIELD]: string },
    options?: { signal?: AbortSignal },
  ) => Promise<void>
  /** Admit a prompt; callers must wait separately for the assistant's completed turn. */
  prompt: (
    input: {
      [SESSION_ID_FIELD]: string
      text: string
      id?: string
      delivery?: "steer" | "queue"
    } & PromptAttachments,
    options?: { signal?: AbortSignal },
  ) => Promise<unknown>
  /** Wait for the session's current turn to finish before extracting a reply. */
  wait: (
    input: { [SESSION_ID_FIELD]: string },
    options?: { signal?: AbortSignal },
  ) => Promise<unknown>
  /** Read conversation messages in chronological order for prompt-aligned extraction. */
  context: (
    input: { [SESSION_ID_FIELD]: string },
    options?: { signal?: AbortSignal },
  ) => Promise<readonly TranscriptMessage[]>
  /** Adapter-observed admission evidence, never a model claim or a host session API method. */
  ownsCompactedTurn?: (input: { [SESSION_ID_FIELD]: string; [PROMPT_ID_KEY]: string }) => boolean
  /** Whether the admission hook observed another request than the queried prompt for this session. */
  foreignAdmission?: SessionApi["ownsCompactedTurn"]
  /** Record a visible milestone without waking the orchestrator's model loop. */
  synthetic?: (
    input: {
      [SESSION_ID_FIELD]: string
      text: string
      description?: string
      metadata?: Record<string, string | number | boolean | null>
      delivery?: "steer" | "queue"
      resume?: boolean
    },
    options?: { signal?: AbortSignal },
  ) => Promise<unknown>
  /** Stop timed-out execution while retaining its transcript for inspection. */
  interrupt?: (
    input: { [SESSION_ID_FIELD]: string; resume: boolean },
    options?: { signal?: AbortSignal },
  ) => Promise<unknown>
}

/** Host attachments core forwards from a command to the same host's prompt. */
type PromptAttachments = Partial<Readonly<Record<"files" | "skills" | "agents", readonly object[]>>>

/** One prompt admission's input. */
type PromptInput = Parameters<SessionApi["prompt"]>[0]

/** A slash-command invocation as core reads it: its session, delivery and prompt. */
type CommandRequest = Readonly<Pick<PromptInput, "sessionID" | "delivery">> & {
  readonly prompt: Readonly<Pick<PromptInput, "text">> & PromptAttachments
}

/** Frame stamped on final reports the invoking agent relays to the user. */
const REPORT_FRAME =
  "[makina final report — relay the report below to the user. Nothing further is requested: do not research, implement, or write anything in response.]"

/** Frame stamped on command notices that are displayed without requesting model work. */
const NOTICE_FRAME = "[makina notice — informational only; no action is requested.]"

/** Frame stamped on role progress milestones published into the invoking turn. */
const ACTIVITY_FRAME = "[makina activity — informational only; the host owns execution]"

/** One framed, model-silent message for a session. */
interface SyntheticNotice {
  sessionId: string
  frame: string
  text: string
  metadata: Record<string, string | number | boolean | null>
}

/**
 * Publish one framed synthetic message without waking the model, bounded as a
 * single host request. Clients display the description, not the model-facing
 * framed text; `resume: false` prevents an idle wakeup (not later queue
 * draining), and `steer` batches messages into the current turn.
 */
function sendSyntheticNotice(
  synthetic: NonNullable<SessionApi["synthetic"]>,
  notice: SyntheticNotice,
  timeoutMs: number,
): Promise<unknown> {
  const { sessionId, frame, text, metadata } = notice
  return boundedHostRequest(
    (signal) =>
      synthetic(
        {
          [SESSION_ID_FIELD]: sessionId,
          text: `${frame}\n${text}`,
          description: text,
          metadata: { source: "makina", ...metadata },
          delivery: "steer",
          resume: false,
        },
        { signal },
      ),
    timeoutMs,
  )
}

/** Final-report and notice delivery through the invoking agent without starting another unit of work. */
interface Notifier {
  /** Deliver a final report through the invoking agent, framed relay-only. */
  report: (text: string, delivery?: "steer" | "queue") => Promise<void>
  /**
   * Display a command notice (usage, refusal, acknowledgement) without spending
   * a model turn when the host supports synthetic messages; otherwise fall back
   * to a framed relay prompt so the notice is never lost.
   */
  notice: (text: string) => Promise<void>
}

/** Bind framed report delivery to one session; delivery defaults to steering its conversation. */
function notifier(
  api: Pick<SessionApi, "prompt" | "synthetic">,
  sessionId: string,
  timeoutMs = HOST_REQUEST_TIMEOUT_MS,
): Notifier {
  const report: Notifier["report"] = async (text, delivery = "steer") => {
    await admitSessionPrompt(
      api,
      {
        [SESSION_ID_FIELD]: sessionId,
        text: `${REPORT_FRAME}\n\n${text}`,
        delivery,
      },
      timeoutMs,
    )
  }
  return {
    report,
    notice: async (text) => {
      const synthetic = api.synthetic?.bind(api)
      if (!synthetic) {
        await report(text)
        return
      }
      await sendSyntheticNotice(
        synthetic,
        { sessionId, frame: NOTICE_FRAME, text, metadata: {} },
        timeoutMs,
      )
    },
  }
}

/** Bound prompt admission without waiting for the model or its long-running tools to finish. */
async function admitSessionPrompt(
  api: Pick<SessionApi, "prompt">,
  input: PromptInput,
  timeoutMs = HOST_REQUEST_TIMEOUT_MS,
): Promise<void> {
  await boundedHostRequest((signal) => api.prompt(input, { signal }), timeoutMs)
}

/**
 * Base class for session delivery failures: bounded host-request timeouts,
 * unconfirmed interruption, retries exhausted without a usable reply, and the
 * failed-turn, lost-session, no-reply and interrupted subclasses that
 * distinguish terminal from fresh-session-recoverable outcomes.
 */
class TransientError extends Error {}

/** An explicit failed host/model turn: preserve its diagnostic without re-observing or resubmitting it. */
class SessionTurnError extends TransientError {}

/**
 * A bound role session no longer exists (the host deleted or replaced it).
 * Retrying the same conversation cannot recover it; the owning stage must
 * retry with a fresh role session instead.
 */
class SessionLostError extends TransientError {}

/**
 * A bound session stayed alive but never delivered a terminal assistant reply
 * after the configured observation retries. The conversation may still be
 * mid-tool-call, so the owning stage retries in a fresh session instead of
 * failing the whole run.
 */
class SessionNoReplyError extends TransientError {}

/**
 * A turn the provider connection failed before the model answered (DNS,
 * connect or reset, after the host's own retries). It stays a failed turn of
 * that conversation, never resubmitted there, but the owning stage restarts in
 * a fresh role session within the bounded session-recovery budget instead of
 * charging the role's attempt.
 */
class SessionTransportError extends SessionTurnError {}

/** The host error type of a provider connection failure. */
const PROVIDER_TRANSPORT_ERROR_TYPE = "provider.transport"

/** The failed-turn error a host diagnostic is: a transport failure or any other failed turn. */
function failedTurnError(error: unknown): SessionTurnError {
  const message = formatTurnError(error)
  if (
    typeof error === "object" &&
    error !== null &&
    (error as { type?: unknown }).type === PROVIDER_TRANSPORT_ERROR_TYPE
  ) {
    return new SessionTransportError(message)
  }
  return new SessionTurnError(message)
}

/** A session turn the host cancellation interrupted: fallout of a stop, not a role failure. */
class SessionInterruptedError extends TransientError {}

/**
 * Host diagnostic shapes that mean the session itself is gone, never a generic 404.
 * The `cause` chain is walked iteratively with a visited set, so a cyclic chain
 * terminates instead of replacing the real diagnostic with a stack overflow.
 */
function isSessionLostError(value: unknown): boolean {
  const visited = new Set<object>()
  let node = value
  while (node && typeof node === "object" && !visited.has(node)) {
    if (node instanceof SessionLostError) {
      return true
    }
    visited.add(node)
    const record = node as Record<string, unknown>
    for (const key of LOST_SESSION_FIELDS) {
      const field = record[key]
      if (typeof field === "string" && lostSessionField(key, field)) {
        return true
      }
    }
    node = record.cause
  }
  return false
}

const LOST_SESSION_FIELDS = ["name", "_tag", "type", "code", "message"] as const

/** The structured `code` a host or engine sets on an error that proves its session absent. */
const SESSION_NOT_FOUND_CODE = "session.not-found"

/**
 * Whether one diagnostic field names session loss. Structured tag fields must
 * equal a known tag exactly; the free-text `message` matches only a sentence
 * that starts with the tag or describes the session itself, so a provider or
 * tool failure that merely embeds a tag mid-text stays a terminal turn failure.
 */
function lostSessionField(key: (typeof LOST_SESSION_FIELDS)[number], field: string): boolean {
  if (key !== "message") {
    return (
      field === SESSION_NOT_FOUND_CODE ||
      field === "session.not_found" ||
      LOST_SESSION_TAG_PATTERN.test(field)
    )
  }
  return (
    LOST_SESSION_MESSAGE_TAG_PATTERN.test(field) ||
    LOST_SESSION_MESSAGE_PATTERN.test(field) ||
    LOST_SESSION_STATE_PATTERN.test(field)
  )
}

/**
 * A host failure that names session loss as a SessionLostError carrying it as
 * `cause`; an existing SessionLostError and every other failure are returned unchanged.
 */
function asSessionLost(error: unknown, message: string): unknown {
  if (error instanceof SessionLostError || !isSessionLostError(error)) {
    return error
  }
  return new SessionLostError(message, { cause: error })
}

/** A deleted session will never answer; retrying it would only burn the transport budget. */
function throwIfSessionLost(error: unknown): void {
  if (isSessionLostError(error)) {
    throw asSessionLost(error, "a role session no longer exists")
  }
}

/** The one report-recovery request for a turn whose admitted request a compaction hid. */
const COMPACTED_REPORT_REQUEST =
  "This conversation was compacted while your previous turn ran, so the host cannot match that turn's final reply to its request. Do not start new work. Reply now with only the final report your previous turn ended with, in exactly the format its request required."
/** Bound for one host session request (lookup, move, admission); it never bounds role work itself. */
const HOST_REQUEST_TIMEOUT_MS = 30_000
const HOST_REQUEST_TIMEOUT_MESSAGE = "host request timed out"
const LOST_SESSION_TAG_PATTERN = /^Session\.?NotFound(?:Error)?$/u
// A message may lead with the host tag ("Session.NotFoundError: ses_1"), but a
// tag embedded later in the text belongs to some other failure.
const LOST_SESSION_MESSAGE_TAG_PATTERN = /^Session\.?NotFound(?:Error)?\b/u
// Free-text fallbacks are anchored to a sentence about the session itself
// ("Session not found", "session ses_1 was deleted"), so a provider or tool
// failure that merely mentions a session ("session.failed: Model not found")
// stays a terminal turn failure instead of triggering fresh-session recovery.
const LOST_SESSION_MESSAGE_PATTERN = /^session(?: [\w-]+)? (?:was )?not found\b/iu
const LOST_SESSION_STATE_PATTERN =
  /^session(?: [\w-]+)? (?:does not exist|no longer exists|was deleted|has been deleted)\b/iu
const MAX_ACTIVITY_WARNINGS = 5
/** Refusal raised when the host cannot relocate a role child into its checkout. */
const MOVE_UNAVAILABLE_REFUSAL = "refused: host cannot move role children into their worktrees"
/** Refusal raised when the host cannot give a role child an isolated build environment. */
const ENVIRONMENT_UNAVAILABLE_REFUSAL = "refused: host cannot isolate role child build environments"
/** Message of every {@link SessionInterruptedError} raised for a cancelled turn. */
const TURN_INTERRUPTED_MESSAGE = "session turn interrupted"
/** Lowest HTTP status in the client-error (4xx) class. */
const HTTP_CLIENT_ERROR_MIN = 400
/** Lowest HTTP status in the server-error (5xx) class. */
const HTTP_SERVER_ERROR_MIN = 500
/** HTTP Request Timeout: a transient 4xx status that warrants a retry. */
const HTTP_REQUEST_TIMEOUT = 408
/** HTTP Too Many Requests: a transient 4xx status that warrants a retry. */
const HTTP_TOO_MANY_REQUESTS = 429
const activityWarnings = new WeakMap<SessionApi, Map<string, Set<string>>>()
const roleEnvironments = new WeakMap<SessionApi, Map<string, () => Promise<void>>>()

/** Consume bounded, deduplicated delivery diagnostics without changing execution outcomes. */
function takeActivityWarnings(api: SessionApi, parentId: string): string[] {
  const sessions = activityWarnings.get(api)
  const warnings = [...(sessions?.get(parentId) ?? [])]
  sessions?.delete(parentId)
  return warnings
}

/** Fold nested-task diagnostics into the main coordinator's final report. */
function forwardActivityWarnings(api: SessionApi, childId: string, parentId: string): string[] {
  const warnings = takeActivityWarnings(api, childId)
  for (const warning of warnings) {
    recordActivityWarning(api, parentId, warning)
  }
  return warnings
}

function recordActivityWarning(api: SessionApi, parentId: string, error: unknown): void {
  const sessions = activityWarnings.get(api) ?? new Map<string, Set<string>>()
  const warnings = sessions.get(parentId) ?? new Set<string>()
  if (warnings.size < MAX_ACTIVITY_WARNINGS) {
    warnings.add(describeHostError(error))
  }
  sessions.set(parentId, warnings)
  activityWarnings.set(api, sessions)
}

/**
 * Render a thrown host value without losing its diagnostic: strings pass
 * through, `Error`s render as their message like every other host report, and
 * plain tagged host/provider objects are formatted from their type, status and
 * message (never their response body) instead of collapsing to `[object Object]`.
 */
function describeHostError(error: unknown): string {
  if (typeof error === "string" || error instanceof Error) {
    return errorMessage(error)
  }
  return formatTurnError(error)
}

/** Read the selected parent model without ever falling back to a catalog default. */
async function selectedSessionModel(api: SessionApi, sessionId: string): Promise<string> {
  const info = await boundedHostRequest(
    (signal) => api.get({ [SESSION_ID_FIELD]: sessionId }, { signal }),
    HOST_REQUEST_TIMEOUT_MS,
  )
  if (info.model === undefined) {
    throw new Error(
      "refused: select a model in the main chat; unset Makina roles inherit that selection",
    )
  }
  if (!api.modelGrammar.accepts(info.model)) {
    throw new Error(
      `${api.modelGrammar.invalid("the main chat's selected model", info.model)}; select a valid model in the main chat — unset Makina roles inherit that selection`,
    )
  }
  return info.model
}

/**
 * Pin each listed role to its override, else the invoking chat's selected model
 * (variant included). The selection is read only when some role inherits it, so a
 * fully pinned set never refuses for a missing selection; each distinct model is
 * checked once and no role ever falls back to a catalog default.
 * @throws {Error} A `refused:` error for a missing selection or an unavailable model;
 * an unavailable configured override names its factory.toml entry.
 */
async function resolveRoleModels<Role extends ModelRole>(options: {
  api: SessionApi
  sessionId: string
  roles: readonly Role[]
  overrides: Partial<Record<Role, string>>
  available: (model: string) => Promise<boolean>
}): Promise<Record<Role, string>> {
  const { roles, overrides } = options
  let inherited: string
  if (roles.some((role) => !overrides[role])) {
    inherited = await selectedSessionModel(options.api, options.sessionId)
  } else {
    inherited = ""
  }
  const models = Object.fromEntries(
    roles.map((role) => [role, overrides[role] ?? inherited]),
  ) as Record<Role, string>
  await Promise.all(
    [...new Set(roles.map((role) => models[role]))].map(async (model) => {
      if (!(await options.available(model))) {
        const pinned = roles.find((role) => overrides[role] === model)
        if (pinned) {
          throw new Error(configuredModelRefusal(pinned, model, options.api.modelGrammar))
        }
        const named = roles.filter((role) => models[role] === model).join("/")
        throw new Error(
          `refused: ${named} model ${model} is unavailable; select an available main-chat model or ${named} override`,
        )
      }
    }),
  )
  return models
}

/** Publish visible progress into the existing turn, never as separate queued model turns. */
async function roleMilestone(
  api: SessionApi,
  parentId: string,
  text: string,
  metadata: Record<string, string | number | boolean | null> = {},
): Promise<void> {
  const synthetic = api.synthetic?.bind(api)
  if (!synthetic) {
    return
  }
  try {
    await sendSyntheticNotice(
      synthetic,
      { sessionId: parentId, frame: ACTIVITY_FRAME, text, metadata },
      HOST_REQUEST_TIMEOUT_MS,
    )
  } catch (error) {
    recordActivityWarning(api, parentId, error)
  }
}

const MILLISECONDS_PER_SECOND = 1000
const SECONDS_PER_MINUTE = 60
const ACTIVITY_HEARTBEAT_MINUTES = 10
const ACTIVITY_HEARTBEAT_MS =
  ACTIVITY_HEARTBEAT_MINUTES * SECONDS_PER_MINUTE * MILLISECONDS_PER_SECOND
/** Host progress for the tool call an activity belongs to. */
type ProgressUpdate = (update: Record<string, unknown>) => Promise<void>
/**
 * Keep a long host-owned tool call observable. Progress is reported
 * immediately; with `notify`, a visible milestone follows at each interval tick.
 * Location liveness needs no help here: a running tool call is execution, which
 * keeps its host location loaded.
 */
function startActivityHeartbeat(
  api: SessionApi,
  sessionId: string,
  text: string,
  options: {
    intervalMs?: number
    progress?: ProgressUpdate
    notify?: boolean
  } = {},
): () => void {
  let stopped = false
  let reporting = false
  const progress = (): void => {
    options.progress?.({ status: "running", detail: text }).catch(() => undefined)
  }
  const tick = (): void => {
    if (stopped) {
      return
    }
    progress()
    if (!options.notify || reporting) {
      return
    }
    reporting = true
    roleMilestone(api, sessionId, text, { action: "activity-heartbeat" })
      .catch(() => undefined)
      .finally(() => {
        reporting = false
      })
  }
  progress()
  const timer = setInterval(tick, options.intervalMs ?? ACTIVITY_HEARTBEAT_MS)
  timer.unref?.()
  return () => {
    if (stopped) {
      return
    }
    stopped = true
    clearInterval(timer)
  }
}

/** Role results return through the active task tool; self-queued synthetic inputs would break its loop. */
function taskRoleApi(api: SessionApi, orchestratorId: string): SessionApi {
  const scoped = new Proxy(api, {
    get(target, key) {
      if (key === "synthetic") {
        return (
          input: Parameters<NonNullable<SessionApi["synthetic"]>>[0],
          options?: { signal?: AbortSignal },
        ) => {
          if (input.sessionID === orchestratorId) {
            return Promise.resolve()
          }
          return target.synthetic?.(input, options) ?? Promise.resolve()
        }
      }
      const value: unknown = Reflect.get(target, key, target)
      if (typeof value === "function") {
        return value.bind(target)
      }
      return value
    },
  })
  const warnings = activityWarnings.get(api) ?? new Map<string, Set<string>>()
  activityWarnings.set(api, warnings)
  activityWarnings.set(scoped, warnings)
  return scoped
}

/** Rename a task child without allowing an activity-delivery failure to change its outcome. */
async function taskSessionTitle(
  api: SessionApi,
  parentId: string,
  sessionId: string,
  title: string,
): Promise<void> {
  const update = api.update?.bind(api)
  if (!update) {
    return
  }
  try {
    await boundedHostRequest(
      (signal) => update({ [SESSION_ID_FIELD]: sessionId, title }, { signal }),
      HOST_REQUEST_TIMEOUT_MS,
    )
  } catch (error) {
    recordActivityWarning(api, parentId, error)
  }
}

/** The transcript fields the turn readers inspect; every {@link TranscriptMessage} fits it. */
interface Message {
  id?: string
  type?: string
  text?: string
  finish?: string
  error?: unknown
  outcome?: string
  status?: string
}

function messageText(message: Message): string {
  if (typeof message.text === "string") {
    return message.text
  }
  return ""
}

/** An assistant reply selected for one prompt, with the provider's finish reason when reported. */
interface AssistantReply {
  id: string
  text: string
  finish?: string
}

/**
 * Provider finish reasons that mark an incomplete reply: the output was cut at
 * the token limit or withheld by a content filter. "unknown" and an absent
 * reason stay accepted, since some providers never report one.
 */
const TRUNCATED_FINISHES: ReadonlySet<string> = new Set(["length", "content-filter"])

/**
 * Return the latest assistant message's text, ignoring non-text content parts.
 * An errored or tool-call-only latest message yields undefined, not an older reply.
 */
function extractAssistantText(messages: readonly TranscriptMessage[]): AssistantReply | undefined {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i] as Message
    if (message.type === "assistant" && message.id) {
      if (message.error || message.finish === "tool-calls") {
        return undefined
      }
      const reply: AssistantReply = { id: message.id, text: messageText(message) }
      if (typeof message.finish === "string") {
        reply.finish = message.finish
      }
      return reply
    }
  }
  return undefined
}

/**
 * The assistant reply that answers `promptText`: the final assistant message
 * after the last user message carrying exactly that text (or its admission ID)
 * and before the next user message; an errored or tool-call-only final message
 * yields undefined. The invoking session is the worker, so the user can
 * interject mid-run — their message and its reply land between factory turns —
 * and the last assistant message alone would then be the wrong one. Only when no admission ID
 * is known does it fall back to the last assistant message for a prompt not found in
 * the context (hosts that reshape injected text); with an admission ID that is not
 * found it returns undefined rather than guess.
 */
function extractReplyAfter(
  messages: readonly TranscriptMessage[],
  promptText: string,
  promptId?: string,
): AssistantReply | undefined {
  const turnMessages = turnWindow(messages, promptText, promptId)
  return turnMessages && extractAssistantText(turnMessages)
}

/**
 * The messages answering `promptText` (see {@link extractReplyAfter}), which both
 * the failed-turn check and reply selection inspect: all messages when no admission
 * ID is known and the prompt is not found, undefined when a known ID is not found.
 */
function turnWindow(
  messages: readonly TranscriptMessage[],
  promptText: string,
  promptId?: string,
): readonly TranscriptMessage[] | undefined {
  const at = messages.findLastIndex((raw) => {
    const message = raw as Message
    return (
      message.type === "user" &&
      ((promptId && message.id === promptId) || (!promptId && messageText(message) === promptText))
    )
  })
  if (at === -1) {
    if (promptId) {
      return undefined
    }
    return messages
  }
  const following = messages.slice(at + 1)
  const nextUser = following.findIndex((raw) => (raw as Message).type === "user")
  if (nextUser === -1) {
    return following
  }
  return following.slice(0, nextUser)
}

/** Explicit model, worktree location, and permissions for a host-created child role session. */
interface SpawnOptions {
  [PARENT_ID_KEY]: string
  title: string
  directory: string
  permissions: PermissionRule[]
  /**
   * Host model reference in the host's grammar (`SessionApi.modelGrammar`). Required: a model-less child
   * session is resolved by the host to an arbitrary catalog default the
   * caller never chose, so every spawn must carry an explicit model — the
   * role's configured override, or the invoking chat's selected model
   * including its variant (the orchestrator and roles without an override).
   */
  model: string
  /** Optional user-facing startup notice; the host still supplies child and model metadata. */
  startedMessage?: string
  /** Configured gates; workers receive task gates only, while exempt architects receive all gates. */
  verification?: Gate[]
  /** Host-authorized architect exemption: raw shell and all configured gates remain available. */
  unrestrictedVerification?: boolean
  /**
   * Programs a checkout-only role's shell keeps (the plan's declared toolchains); absent keeps every
   * toolchain installed under the home directory.
   */
  toolchains?: readonly string[]
  /** Trees outside the checkout a checkout-only role reads but never writes. */
  readable?: readonly string[]
}

/** Spawn a role subagent session on the configured model. */
async function spawnSession(api: SessionApi, options: SpawnOptions): Promise<string> {
  if (typeof options.model !== "string" || options.model.trim() === "") {
    throw new Error(
      "refused: spawning a model-less child session — pass the role's configured model (a model-less session runs on an arbitrary catalog default)",
    )
  }
  if (!api.modelGrammar.accepts(options.model)) {
    throw new Error(api.modelGrammar.invalid("role model", options.model))
  }
  const move = api.move?.bind(api)
  if (!(move || api.bindsCheckoutAtCreate)) {
    throw new Error(MOVE_UNAVAILABLE_REFUSAL)
  }
  if (!api.interrupt) {
    throw new Error("refused: host cannot cancel role child execution")
  }
  const isolate = api.environment?.bind(api)
  if (!isolate) {
    throw new Error(ENVIRONMENT_UNAVAILABLE_REFUSAL)
  }
  const session = await createRoleSession(api, options)
  try {
    await prepareRoleSession(api, { move, isolate }, options, session.id)
  } catch (error) {
    const primary = asSessionLost(error, "a role session disappeared during setup")
    const cleanupFailures = await discardFailedRoleSession(api, session.id)
    if (cleanupFailures.length === 0) {
      throw primary
    }
    // Name the actual setup failure first; the cause chain keeps session-loss
    // detection, and the leaked-child failures stay reported rather than swallowed.
    const message = describeHostError(primary)
    // Biome's useErrorCause ignores the options argument of AggregateError, so the
    // cause is defined as the same non-enumerable own property the options set.
    throw Object.defineProperty(
      new AggregateError([primary, ...cleanupFailures], message),
      "cause",
      {
        value: primary,
        writable: true,
        configurable: true,
      },
    )
  }
  return session.id
}

/**
 * Remove a child whose setup failed and dispose its environment, collecting
 * (never throwing) cleanup failures so they cannot replace the setup error.
 * An already-deleted child needs no removal and is not a failure.
 */
async function discardFailedRoleSession(api: SessionApi, sessionId: string): Promise<unknown[]> {
  const failures: unknown[] = []
  try {
    await boundedHostRequest(
      (signal) => api.remove({ [SESSION_ID_FIELD]: sessionId }, { signal }),
      HOST_REQUEST_TIMEOUT_MS,
    )
  } catch (error) {
    if (!isSessionLostError(error)) {
      failures.push(error)
    }
  }
  try {
    await disposeRoleEnvironment(api, sessionId)
  } catch (error) {
    failures.push(error)
  }
  return failures
}

/** Host capabilities spawnSession verified before creating a role child. */
interface RoleSetupCapabilities {
  /** Absent only on a host that binds the checkout at create. */
  move: NonNullable<SessionApi["move"]> | undefined
  isolate: NonNullable<SessionApi["environment"]>
}

/** Move, isolate, authorize and announce one freshly created role child. */
async function prepareRoleSession(
  api: SessionApi,
  capabilities: RoleSetupCapabilities,
  options: SpawnOptions,
  sessionId: string,
): Promise<void> {
  if (capabilities.move) {
    await moveSessionToDirectory(api, capabilities.move, sessionId, options.directory)
  } else {
    await boundedHostRequest(
      (signal) => verifySessionDirectory(api, sessionId, options.directory, signal),
      HOST_REQUEST_TIMEOUT_MS,
    )
  }
  await isolateRoleEnvironment(api, capabilities.isolate, sessionId, options)
  if (options.verification) {
    bindVerification(
      sessionId,
      options.directory,
      options.verification,
      options.unrestrictedVerification,
    )
  }
  await roleMilestone(
    api,
    options.parentID,
    options.startedMessage ?? `${options.title} started on ${options.model} (${sessionId}).`,
    {
      [CHILD_SESSION_ID_KEY]: sessionId,
      model: options.model,
      stage: "started",
    },
  )
}

/**
 * Create a role child under its parent when that parent still exists. A host
 * deletion removes the parent's session tree, so a resumed stage must be able
 * to spawn a durable replacement instead of failing every new role with
 * `Session.NotFoundError`.
 */
async function createRoleSession(api: SessionApi, options: SpawnOptions): Promise<{ id: string }> {
  const parentId = await liveParentId(api, options.parentID)
  try {
    return await createChildSession(api, options, parentId)
  } catch (error) {
    if (!(parentId && isSessionLostError(error))) {
      throw error
    }
    return createChildSession(api, options, undefined)
  }
}

async function liveParentId(api: SessionApi, parentId: string): Promise<string | undefined> {
  try {
    await boundedHostRequest(
      (signal) => api.get({ [SESSION_ID_FIELD]: parentId }, { signal }),
      HOST_REQUEST_TIMEOUT_MS,
    )
    return parentId
  } catch (error) {
    // A transient read failure preserves the normal parented spawn; only a
    // proven missing session authorizes a parentless replacement.
    if (isSessionLostError(error)) {
      return undefined
    }
    return parentId
  }
}

function createChildSession(
  api: SessionApi,
  options: SpawnOptions,
  parentId: string | undefined,
): Promise<{ id: string }> {
  const spec: SessionSpec = {
    title: `${options.title} · ${options.model}`,
    parentId,
    directory: options.directory,
    // A host enforcing the checkout-only rule natively must also let the role read its readable trees.
    rules: [...options.permissions, ...readableTreeRules(options.readable ?? [])],
    model: options.model,
  }
  return boundedHostRequest((signal) => api.create(spec, { signal }), HOST_REQUEST_TIMEOUT_MS)
}

async function isolateRoleEnvironment(
  api: SessionApi,
  isolate: RoleSetupCapabilities["isolate"],
  sessionId: string,
  options: Pick<SpawnOptions, "directory" | "permissions" | "toolchains" | "readable">,
): Promise<void> {
  const { directory } = options
  const environment = await executionEnvironment(directory)
  const environments = roleEnvironments.get(api) ?? new Map<string, () => Promise<void>>()
  roleEnvironments.set(api, environments)
  environments.set(sessionId, environment.dispose)
  // Role shells search the same login-shell PATH as host gates, so a proof a role reruns finds the same tools.
  const variables = {
    ...environment.variables,
    ...(await executionPathVariables()),
    ...checkoutOnlyVariables(options),
  }
  await boundedHostRequest(
    (signal) =>
      isolate(
        {
          [SESSION_ID_FIELD]: sessionId,
          variables,
          checkout: directory,
          checkoutOnly: confinesToCheckout(options.permissions),
        },
        { signal },
      ),
    HOST_REQUEST_TIMEOUT_MS,
  )
}

async function disposeRoleEnvironment(api: SessionApi, sessionId: string): Promise<void> {
  clearVerification(sessionId)
  try {
    await api.clearEnvironment?.({ [SESSION_ID_FIELD]: sessionId })
  } finally {
    // The registry entry goes first, so a failing host call or dispose callback never leaks it.
    const dispose = roleEnvironments.get(api)?.get(sessionId)
    roleEnvironments.get(api)?.delete(sessionId)
    await dispose?.()
  }
}

/**
 * Read the raw session location, including folders that have not been
 * initialized with Git. The host lookup is bounded, so a hung request refuses
 * the command with a timeout instead of blocking it forever.
 * @throws {Error} When the lookup times out, is cancelled, or reports no directory.
 */
async function sessionLocation(
  api: Pick<SessionApi, "get">,
  sessionId: string,
  signal?: AbortSignal,
  timeoutMs = HOST_REQUEST_TIMEOUT_MS,
): Promise<string> {
  const info = await boundedHostRequest(
    (requestSignal) => api.get({ [SESSION_ID_FIELD]: sessionId }, { signal: requestSignal }),
    timeoutMs,
    "host session lookup timed out",
    signal,
  )
  if (!info.directory) {
    throw new Error("cannot determine the session's repository directory")
  }
  return info.directory
}

/**
 * Resolve supported host location shapes to a checkout root; missing metadata
 * refuses the command. `signal` (a tool call's cancellation) abandons the
 * bounded host lookup at once instead of waiting out its timeout.
 * @throws {Error} When the lookup fails, times out or is cancelled, or the location is not in Git.
 */
async function sessionCheckoutRoot(
  api: Pick<SessionApi, "get">,
  sessionId: string,
  signal?: AbortSignal,
): Promise<string> {
  return repositoryRoot(await sessionLocation(api, sessionId, signal))
}

/**
 * Move a freshly created role child into its checkout and verify the host
 * reports it there before any work is admitted; spawnSession reports a child
 * that vanished here as a lost session the owning stage retries afresh.
 */
async function moveSessionToDirectory(
  api: SessionApi,
  move: NonNullable<SessionApi["move"]>,
  sessionId: string,
  directory: string,
): Promise<void> {
  await boundedHostRequest(async (signal) => {
    await move({ [SESSION_ID_FIELD]: sessionId, directory, delivery: "steer" }, { signal })
    await api.wait({ [SESSION_ID_FIELD]: sessionId }, { signal })
    await verifySessionDirectory(api, sessionId, directory, signal)
  }, HOST_REQUEST_TIMEOUT_MS)
}

/**
 * Confirm the host reports `sessionId` in `directory`: the one check shared by a moved child and a
 * child bound at create, so neither is admitted into a checkout the host did not confirm.
 * @throws {Error} A `refused:` error naming the session when the host reports another directory.
 */
async function verifySessionDirectory(
  api: Pick<SessionApi, "get">,
  sessionId: string,
  directory: string,
  signal?: AbortSignal,
): Promise<void> {
  const info = await api.get({ [SESSION_ID_FIELD]: sessionId }, { signal })
  if (info.directory !== directory) {
    throw new Error(`refused: role child ${sessionId} did not move to ${directory}`)
  }
}

/** Stop a child and retain its inspectable transcript before announcing its completion. */
async function finishRoleSession(
  api: SessionApi,
  parentId: string,
  sessionId: string,
  timeoutMs = HOST_REQUEST_TIMEOUT_MS,
): Promise<void> {
  await interruptRole(api, sessionId, timeoutMs)
  await disposeRoleEnvironment(api, sessionId)
  await roleMilestone(api, parentId, "A role finished.", {
    [CHILD_SESSION_ID_KEY]: sessionId,
    stage: "finished",
  })
}

async function interruptRole(api: SessionApi, sessionId: string, timeoutMs: number): Promise<void> {
  const interrupt = api.interrupt?.bind(api)
  if (!interrupt) {
    throw new TransientError(
      "cannot confirm interruption of a role session: host cancellation is unavailable",
    )
  }
  try {
    await boundedHostRequest(
      (signal) => interrupt({ [SESSION_ID_FIELD]: sessionId, resume: false }, { signal }),
      timeoutMs,
    )
  } catch (error) {
    // The session is already gone: there is no turn left to interrupt, and
    // cleanup must not replace the stage outcome with a NotFound failure.
    if (isSessionLostError(error)) {
      return
    }
    throw new TransientError(
      `cannot confirm interruption of a role session: ${describeHostError(error)}`,
      { cause: error },
    )
  }
}

/** Retry and delivery policy for a prompt; retries count attempts after the initial submission. */
interface PromptOptions {
  /** Forward original request attachments without changing their text offsets. */
  attachments?: PromptAttachments
  /** Transient (model/network) retries; these never consume the developer retry or merge budget. */
  retries: number
  /** Delay before the first retry; it doubles per retry up to `RETRY_BACKOFF_CEILING_MS`. */
  backoffMs: number
  /** Delivery stamped on the prompt — the command's own delivery. */
  delivery?: "steer" | "queue"
  /** Individual host requests and long-poll slices stay bounded, never the worker's execution. */
  requestTimeoutMs?: number
  /** Explicit role-tool cancellation; workers otherwise continue until the turn limit. */
  signal?: AbortSignal
  /**
   * Wall-clock bound for the whole prompt, retries included; expiry interrupts the session and
   * fails the turn terminally. Defaults to {@link ROLE_TURN_LIMIT_MS}; `null` lifts it for a
   * coordinator whose turn legitimately spans its entire task.
   */
  turnLimitMs?: number | null
  /** Receives the tokens each turn's new messages report, once per message even across retries. */
  onUsage?: (tokens: TokenTotals) => void
}

/**
 * Bound one host request or long-poll slice (or a short composite of them),
 * clearing its timer on every outcome; never role work itself.
 */
async function boundedHostRequest<T>(
  work: (signal: AbortSignal) => Promise<T>,
  timeoutMs: number,
  message = HOST_REQUEST_TIMEOUT_MESSAGE,
  signal?: AbortSignal,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const controller = new AbortController()
  let abort: (() => void) | undefined
  try {
    if (signal?.aborted) {
      throw new SessionInterruptedError(TURN_INTERRUPTED_MESSAGE)
    }
    const cancelled = new Promise<never>((_resolve, reject) => {
      abort = () => {
        reject(new SessionInterruptedError(TURN_INTERRUPTED_MESSAGE))
        controller.abort()
      }
      signal?.addEventListener("abort", abort, { once: true })
    })
    return await Promise.race([
      work(controller.signal),
      cancelled,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          reject(new TransientError(message))
          controller.abort()
        }, timeoutMs)
      }),
    ])
  } finally {
    clearTimeout(timer)
    if (abort) {
      signal?.removeEventListener("abort", abort)
    }
  }
}

/** Default bound on one role prompt: a model still looping after this long is not converging. */
const ROLE_TURN_LIMIT_MS = 14_400_000

/**
 * Submit a prompt to a session, wait for the turn to end, and return the
 * reply that answers it (see extractReplyAfter), never a pre-existing reply.
 * Transport/observation failures retry with doubling backoff: a prompt confirmed
 * admitted is never resubmitted, while one whose admission was not confirmed is
 * retried under the same idempotent admission ID;
 * explicit failed-turn diagnostics are surfaced immediately, not retried as missing text.
 * @throws {TransientError} When the initial attempt and all retries fail.
 * @throws {SessionTurnError} When the host reports a terminal turn failure or rejects a permanent request.
 */
async function promptAndExtract(
  api: SessionApi,
  sessionId: string,
  text: string,
  options: PromptOptions,
): Promise<string> {
  if (options.turnLimitMs === null) {
    return promptTurn(api, sessionId, text, options)
  }
  const limitMs = options.turnLimitMs ?? ROLE_TURN_LIMIT_MS
  const limit = AbortSignal.timeout(limitMs)
  const signals = [limit]
  if (options.signal) {
    signals.push(options.signal)
  }
  const signal = AbortSignal.any(signals)
  try {
    return await promptTurn(api, sessionId, text, { ...options, signal })
  } catch (error) {
    if (error instanceof SessionInterruptedError && limit.aborted && !options.signal?.aborted) {
      throw new SessionTurnError(`session turn exceeded ${limitMs} ms and was interrupted`, {
        cause: error,
      })
    }
    throw error
  }
}

function promptTurn(
  api: SessionApi,
  sessionId: string,
  text: string,
  options: PromptOptions,
): Promise<string> {
  return promptAttempt(freshTurn(api, sessionId, text, options))
}

/** A not yet admitted turn with its own idempotent admission key. */
function freshTurn(
  api: SessionApi,
  sessionId: string,
  text: string,
  options: PromptOptions,
): TurnContext {
  return {
    api,
    sessionId,
    text,
    options,
    recovery: false,
    state: {
      admissionId: `msg_${crypto.randomUUID()}`,
      submitted: false,
      baselineCaptured: false,
      previousIds: new Set(),
      countedIds: new Set(),
    },
  }
}

interface TurnContext {
  api: SessionApi
  sessionId: string
  text: string
  options: PromptOptions
  /** Set on the one report-recovery turn, which never starts another. */
  recovery: boolean
  state: {
    admissionId: string
    admitted?: { id?: string }
    submitted: boolean
    baselineCaptured: boolean
    previousIds: Set<string | undefined>
    /** Messages whose token usage `onUsage` already received. */
    countedIds: Set<string>
    /**
     * A fresh completed compaction hid the admitted request and no admission
     * evidence proves the turn ours or another's, so its reply cannot be correlated.
     */
    hiddenByCompaction?: boolean
  }
}

/** Retry transport work in order while retaining one admission key and the configured turn policy. */
async function promptAttempt(context: TurnContext, attempt = 0): Promise<string> {
  const { api, sessionId, text, options, state } = context
  try {
    const messages = await readTurnMessages(
      context,
      attempt,
      options.signal ?? new AbortController().signal,
    )
    const turnMessages = turnWindow(messages, text, state.admitted?.id)
    reportTurnUsage(context, turnMessages)
    assertTurnSucceeded(context, turnMessages)
    return freshReplyText(turnMessages && extractAssistantText(turnMessages), state)
  } catch (error) {
    throwIfSessionLost(error)
    if (error instanceof SessionTurnError) {
      throw error
    }
    if (permanentProviderError(error)) {
      throw new SessionTurnError(formatTurnError(error), { cause: error })
    }
    if (error instanceof SessionInterruptedError) {
      await interruptRole(api, sessionId, options.requestTimeoutMs ?? HOST_REQUEST_TIMEOUT_MS)
      throw error
    }
    if (attempt < options.retries) {
      return promptAttempt(context, attempt + 1)
    }
    return exhaustedTurn(context, error)
  }
}

/**
 * Settle a turn whose retries are spent: a reply a compaction hid without
 * admission evidence gets its one report recovery, any other missing reply
 * stays a no-reply, and every other failure becomes a transient failure.
 */
function exhaustedTurn(context: TurnContext, error: unknown): Promise<string> {
  if (!(error instanceof SessionNoReplyError)) {
    throw new TransientError(
      `session failed after ${context.options.retries} transient retries: ${describeHostError(error)}`,
      { cause: error },
    )
  }
  if (context.state.hiddenByCompaction && !context.recovery) {
    return recoverCompactedReport(context)
  }
  throw error
}

/** Hand the tokens a turn's new messages report to `onUsage`, including those of a failed turn. */
function reportTurnUsage(context: TurnContext, turnMessages?: readonly TranscriptMessage[]): void {
  const { onUsage } = context.options
  if (!(onUsage && turnMessages)) {
    return
  }
  const fresh = turnMessages.filter((raw) => !context.state.previousIds.has((raw as Message).id))
  const tokens = newMessageTokens(fresh, context.state.countedIds)
  if (totalTokens(tokens) > 0) {
    onUsage(tokens)
  }
}

/**
 * A fresh reply's text; a truncated or filtered one is a terminal provider outcome,
 * never partial text or a retryable no-reply.
 * @throws {SessionTurnError} For a fresh reply cut by the token limit or a content filter.
 * @throws {SessionNoReplyError} When no fresh reply has text.
 */
function freshReplyText(reply: AssistantReply | undefined, state: TurnContext["state"]): string {
  if (reply && !state.previousIds.has(reply.id)) {
    if (reply.finish && TRUNCATED_FINISHES.has(reply.finish)) {
      throw new SessionTurnError(`assistant reply ended with finish=${reply.finish}`)
    }
    if (reply.text.trim() !== "") {
      return reply.text
    }
  }
  throw new SessionNoReplyError("session produced no assistant reply")
}

function assertTurnSucceeded(
  context: TurnContext,
  turnMessages?: readonly TranscriptMessage[],
): void {
  if (!turnMessages) {
    return
  }
  const fresh = turnMessages.filter((raw) => !context.state.previousIds.has((raw as Message).id))
  for (const raw of fresh.toReversed()) {
    const message = raw as Message
    const outcome = messageOutcome(message)
    if (outcome === "interrupted") {
      throw new SessionInterruptedError(TURN_INTERRUPTED_MESSAGE)
    }
    if (outcome === "failed") {
      throw failedTurnError(message.error)
    }
    if (outcome === "succeeded") {
      return
    }
  }
}

function messageOutcome(message: Message): string | undefined {
  if (message.type === "idle") {
    return message.outcome
  }
  if (message.type === "assistant" && (message.error || message.finish === "error")) {
    return "failed"
  }
  if (message.type === "assistant" && message.finish === "stop") {
    return "succeeded"
  }
  return undefined
}

function permanentProviderError(error: unknown): boolean {
  if (!error || typeof error !== "object") {
    return false
  }
  const value = error as { type?: unknown; status?: unknown }
  if (value.type === "provider.invalid-request") {
    return true
  }
  return (
    typeof value.status === "number" &&
    value.status >= HTTP_CLIENT_ERROR_MIN &&
    value.status < HTTP_SERVER_ERROR_MIN &&
    value.status !== HTTP_REQUEST_TIMEOUT &&
    value.status !== HTTP_TOO_MANY_REQUESTS
  )
}

/** The type rendered for a host failure that names none. */
const DEFAULT_TURN_ERROR_TYPE = "session.failed"

/** The message rendered for a host failure that carries no diagnostic text. */
const MISSING_TURN_DIAGNOSTIC = "host supplied no diagnostic"

/**
 * Render a host failure as `<type>[ (HTTP n)]: <message>`. A missing, string or
 * diagnostic-free object error uses the same shape and fallbacks, so one host
 * condition never surfaces in two spellings.
 */
function formatTurnError(error: unknown): string {
  if (!error || typeof error !== "object") {
    let choice: string
    if (typeof error === "string" && error) {
      choice = error
    } else {
      choice = MISSING_TURN_DIAGNOSTIC
    }
    return `${DEFAULT_TURN_ERROR_TYPE}: ${choice}`
  }
  const value = error as { type?: unknown; message?: unknown; status?: unknown }
  let type: string
  if (typeof value.type === "string") {
    ;({ type } = value)
  } else {
    type = DEFAULT_TURN_ERROR_TYPE
  }
  let status: string
  if (typeof value.status === "number") {
    status = ` (HTTP ${value.status})`
  } else {
    status = ""
  }
  let message: string
  if (typeof value.message === "string") {
    ;({ message } = value)
  } else {
    message = MISSING_TURN_DIAGNOSTIC
  }
  // Deliberately exclude response bodies, which may contain credentials or unrelated request data.
  return `${type}${status}: ${message}`
}

function turnHostRequest<T>(
  context: TurnContext,
  work: (requestSignal: AbortSignal) => Promise<T>,
): Promise<T> {
  return boundedHostRequest(
    work,
    context.options.requestTimeoutMs ?? HOST_REQUEST_TIMEOUT_MS,
    HOST_REQUEST_TIMEOUT_MESSAGE,
    context.options.signal,
  )
}

/** Expired wait requests only renew observation; they never interrupt the worker or resubmit work. */
function waitForTurn(
  api: SessionApi,
  sessionId: string,
  timeoutMs: number,
  cancellation?: AbortSignal,
): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const next = (): void => {
      boundedHostRequest(
        (signal) => api.wait({ [SESSION_ID_FIELD]: sessionId }, { signal }),
        timeoutMs,
        HOST_REQUEST_TIMEOUT_MESSAGE,
        cancellation,
      ).then(resolve, (error: unknown) => {
        if (error instanceof TransientError && error.message === HOST_REQUEST_TIMEOUT_MESSAGE) {
          next()
          return
        }
        reject(error)
      })
    }
    next()
  })
}

async function readTurnMessages(
  context: TurnContext,
  attempt: number,
  signal: AbortSignal,
): Promise<readonly TranscriptMessage[]> {
  const { api, sessionId, text, options, state } = context
  if (attempt > 0) {
    await sleep(doublingBackoffMs(options.backoffMs, attempt), signal)
  }
  if (!state.baselineCaptured) {
    const before = await turnHostRequest(context, (requestSignal) =>
      api.context({ [SESSION_ID_FIELD]: sessionId }, { signal: requestSignal }),
    )
    for (const message of before) {
      state.previousIds.add((message as Message).id)
    }
    state.baselineCaptured = true
  }
  if (!state.submitted) {
    const input: PromptInput = {
      ...options.attachments,
      [SESSION_ID_FIELD]: sessionId,
      id: state.admissionId,
      text,
    }
    if (options.delivery) {
      input.delivery = options.delivery
    }
    state.admitted = (await turnHostRequest(context, (requestSignal) =>
      api.prompt(input, { signal: requestSignal }),
    )) as { id?: string } | undefined
    state.submitted = true
  }
  await waitForTurn(
    api,
    sessionId,
    options.requestTimeoutMs ?? HOST_REQUEST_TIMEOUT_MS,
    options.signal,
  )
  const messages = await turnHostRequest(context, (requestSignal) =>
    api.context({ [SESSION_ID_FIELD]: sessionId }, { signal: requestSignal }),
  )
  const promptId = state.admitted?.id
  if (!promptId || messages.some((raw) => (raw as Message).id === promptId)) {
    return messages
  }
  return compactedTurnMessages(context, messages, promptId)
}

/**
 * Ask the session once, as a fresh admission, for the final report of a turn
 * whose request a compaction hid without admission evidence. The new request
 * is visible after the compaction, so its reply correlates by its own admission;
 * the hidden turn's reply is never adopted and its work is never resubmitted.
 */
function recoverCompactedReport(context: TurnContext): Promise<string> {
  const { api, sessionId, options } = context
  appendDiagnostic(
    `role session ${sessionId}: a compaction hid the admitted request and no admission evidence correlated its reply; requesting the final report once`,
  )
  return promptAttempt({
    ...freshTurn(api, sessionId, COMPACTED_REPORT_REQUEST, options),
    recovery: true,
  })
}

/** Restore only a host-proven boundary; never treat summary prose or a merely new reply as correlation. */
function compactedTurnMessages(
  context: TurnContext,
  messages: readonly TranscriptMessage[],
  promptId: string,
): readonly TranscriptMessage[] {
  const compacted = messages.findIndex((raw) => {
    const message = raw as Message
    return (
      message.type === "compaction" &&
      message.status === "completed" &&
      Boolean(message.id) &&
      !context.state.previousIds.has(message.id)
    )
  })
  if (compacted === -1 || messages.some((raw) => (raw as Message).type === "user")) {
    return messages
  }
  const admission = { [SESSION_ID_FIELD]: context.sessionId, [PROMPT_ID_KEY]: promptId }
  if (!context.api.ownsCompactedTurn?.(admission)) {
    context.state.hiddenByCompaction = !context.api.foreignAdmission?.(admission)
    return messages
  }
  // The native admission hook observed this exact prompt and no subsequent prompt;
  // the fresh completed compaction therefore replaced its boundary, not another turn's.
  return [{ type: "user", id: promptId, text: context.text }, ...messages.slice(compacted)]
}

/**
 * Waits `ms` unless `signal` aborts first; an abort (including one already
 * signalled) rejects with the shared turn-interruption error so retry loops stop.
 */
function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return delay(ms, undefined, { signal }).catch(() => {
    throw new SessionInterruptedError(TURN_INTERRUPTED_MESSAGE)
  })
}

export type {
  CommandRequest,
  ProgressUpdate,
  PromptAttachments,
  PromptInput,
  PromptOptions,
  SessionApi,
  SpawnOptions,
}
export {
  admitSessionPrompt,
  boundedHostRequest,
  COMPACTED_REPORT_REQUEST,
  extractReplyAfter,
  finishRoleSession,
  forwardActivityWarnings,
  HOST_REQUEST_TIMEOUT_MS,
  isSessionLostError,
  NOTICE_FRAME,
  notifier,
  promptAndExtract,
  REPORT_FRAME,
  resolveRoleModels,
  roleMilestone,
  SESSION_NOT_FOUND_CODE,
  SessionInterruptedError,
  SessionLostError,
  SessionNoReplyError,
  SessionTransportError,
  SessionTurnError,
  selectedSessionModel,
  sessionCheckoutRoot,
  sessionLocation,
  spawnSession,
  startActivityHeartbeat,
  TransientError,
  TURN_INTERRUPTED_MESSAGE,
  takeActivityWarnings,
  taskRoleApi,
  taskSessionTitle,
}

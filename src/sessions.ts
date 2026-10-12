/** Session helpers for the in-thread factory and commands. */
import { modelReferencePattern } from "./patterns.ts"

export interface SessionApi {
  create: (input?: Record<string, unknown>) => Promise<{ id: string }>
  get: (input: { sessionID: string }) => Promise<Record<string, unknown>>
  remove: (input: { sessionID: string }) => Promise<void>
  prompt: (input: Record<string, unknown>) => Promise<unknown>
  wait: (input: { sessionID: string }) => Promise<unknown>
  context: (input: { sessionID: string }) => Promise<readonly unknown[]>
}

/**
 * The chat-side contract of every makina command: the invoking session is the
 * orchestrator — plan authoring and factory control evolve in its
 * conversation, visible and steerable. Factory roles configured in
 * `.makina/factory.toml [models]` delegate their work turns to subagents the
 * host spawns on the configured models (spawnSession below); roles left unset
 * stay in the conversation as prompts. The only message the host still injects
 * on its own behalf is the framed final report, relayed once the work is done;
 * per-step progress needs no notes, because every in-thread step is already
 * a turn in that same conversation.
 */

/** Frame stamped on final reports the invoking agent relays to the user. */
export const REPORT_FRAME =
  "[makina final report — relay the report below to the user. Nothing further is requested: do not research, implement, or write anything in response.]"

export interface Notifier {
  /** Deliver a final report through the invoking agent, framed relay-only. */
  report: (text: string, delivery?: "steer" | "queue") => Promise<void>
}

export function notifier(
  api: Pick<SessionApi, "prompt">,
  sessionId: string,
  _log: (message: string) => void,
): Notifier {
  return {
    report: async (text, delivery = "steer") => {
      await api.prompt({
        sessionID: sessionId,
        text: `${REPORT_FRAME}\n\n${text}`,
        delivery,
      })
    },
  }
}

export class TransientError extends Error {}

interface Message {
  id?: string
  type?: string
  content?: Array<{ type?: string; text?: string }>
  finish?: string
  error?: unknown
}

function messageText(message: Message): string {
  return (message.content ?? [])
    .filter((part) => part?.type === "text")
    .map((part) => part.text ?? "")
    .join("\n")
}

export function extractAssistantText(
  messages: readonly unknown[],
): { id: string; text: string } | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i] as Message
    if (message.type === "assistant" && message.id) {
      if (message.error || message.finish === "tool-calls") return undefined
      return { id: message.id, text: messageText(message) }
    }
  }
  return undefined
}

/**
 * The assistant reply that answers `promptText`: the first assistant message
 * after the last user message carrying exactly that text (or its admission ID). The invoking session
 * is the worker, so the user can interject mid-run — their message and its
 * reply land between factory turns — and the last assistant message alone
 * would then be the wrong one. Tool-call continuations are skipped in favor of
 * the final assistant response before the next user message. Falls back to the last assistant message when
 * the prompt is not found in the context (hosts that reshape injected text).
 */
export function extractReplyAfter(
  messages: readonly unknown[],
  promptText: string,
  promptId?: string,
): { id: string; text: string } | undefined {
  const at = messages.findLastIndex((raw) => {
    const message = raw as Message
    return (
      message.type === "user" &&
      (promptId ? message.id === promptId : messageText(message) === promptText)
    )
  })
  if (at === -1) {
    return promptId ? undefined : extractAssistantText(messages)
  }
  const following = messages.slice(at + 1)
  const nextUser = following.findIndex((raw) => (raw as Message).type === "user")
  return extractAssistantText(nextUser === -1 ? following : following.slice(0, nextUser))
}

/** Parse a `provider/model` (optional `#variant`) id into a session Model.Ref. */
export function parseModelRef(model: string): {
  providerID: string
  id: string
  variant?: string
} {
  if (!modelReferencePattern.test(model)) {
    throw new Error("model must be a provider/model id (optional #variant)")
  }
  const slash = model.indexOf("/")
  const providerId = model.slice(0, slash)
  const rest = model.slice(slash + 1)
  const [id, variant] = rest.split("#", 2)
  return variant ? { providerID: providerId, id, variant } : { providerID: providerId, id }
}

export interface SpawnOptions {
  parentID: string
  title: string
  directory: string
  agent: string
  permissions: Array<{ action: string; resource: string; effect: string }>
  /**
   * `provider/model` id (optional `#variant`). Required: a model-less child
   * session is resolved by the host to an arbitrary catalog default the
   * caller never chose, so every spawn must carry an explicit model — the
   * role's `factory.toml` value.
   */
  model: string
}

/** Spawn a role subagent session on the configured model. */
export async function spawnSession(api: SessionApi, options: SpawnOptions): Promise<string> {
  if (typeof options.model !== "string" || options.model.trim() === "") {
    throw new Error(
      "refused: spawning a model-less child session — pass the role's configured model (a model-less session runs on an arbitrary catalog default)",
    )
  }
  const session = await api.create({
    parentID: options.parentID,
    title: options.title,
    agent: options.agent,
    location: { directory: options.directory },
    permissions: options.permissions,
    model: parseModelRef(options.model),
  })
  return session.id
}

export interface PromptOptions {
  /** Transient (model/network) retries; these do not consume gate/review caps. */
  retries: number
  backoffMs: number
  /** Delivery stamped on the prompt — the command's own delivery. */
  delivery?: "steer" | "queue"
}

/**
 * Submit a prompt to a session, wait for the turn to end, and return the
 * reply that answers it (see extractReplyAfter). Model/network failures
 * retry with doubling backoff.
 */
export async function promptAndExtract(
  api: SessionApi,
  sessionId: string,
  text: string,
  options: PromptOptions,
): Promise<string> {
  let lastError: unknown
  // Each retry must await the previous prompt before submitting the next one.
  for (let attempt = 0; attempt <= options.retries; attempt++) {
    if (attempt > 0) {
      // biome-ignore lint/performance/noAwaitInLoops: Backoff is part of ordered retry scheduling.
      await sleep(options.backoffMs * 2 ** (attempt - 1))
    }
    try {
      const before = await api.context({ sessionID: sessionId })
      const previousIds = new Set(before.map((message) => (message as Message).id))
      const input: Record<string, unknown> = { sessionID: sessionId, text }
      if (options.delivery) {
        input.delivery = options.delivery
      }
      const admitted = (await api.prompt(input)) as { id?: string } | undefined
      await api.wait({ sessionID: sessionId })
      const messages = await api.context({ sessionID: sessionId })
      const reply = extractReplyAfter(messages, text, admitted?.id)
      if (!reply || previousIds.has(reply.id) || reply.text.trim() === "") {
        throw new TransientError("session produced no assistant reply")
      }
      return reply.text
    } catch (error) {
      lastError = error
    }
  }
  throw new TransientError(
    `session failed after ${options.retries} transient retries: ${String(lastError)}`,
  )
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

/** Session helpers for the in-thread factory and commands. */

export interface SessionApi {
  get(input: { sessionID: string }): Promise<Record<string, unknown>>
  prompt(input: Record<string, unknown>): Promise<unknown>
  wait(input: { sessionID: string }): Promise<unknown>
  context(input: { sessionID: string }): Promise<readonly unknown[]>
}

/**
 * The chat-side contract of every makina command: the invoking session IS the
 * worker — plan authoring and every factory turn (develop, review relay,
 * fixes, integration) evolve in its conversation, visible and steerable. The
 * only message the host still injects on its own behalf is the framed final
 * report, relayed once the work is done; per-step progress needs no notes,
 * because every step is already a turn in that same conversation.
 */

/** Frame stamped on final reports the invoking agent relays to the user. */
export const REPORT_FRAME =
  "[makina final report — relay the report below to the user. Nothing further is requested: do not research, implement, or write anything in response.]"

export interface Notifier {
  /** Deliver a final report through the invoking agent, framed relay-only. */
  report(text: string, delivery?: "steer" | "queue"): Promise<void>
}

export function notifier(
  api: Pick<SessionApi, "prompt">,
  sessionID: string,
  log: (message: string) => void,
): Notifier {
  return {
    report: async (text, delivery = "steer") => {
      await api.prompt({ sessionID, text: `${REPORT_FRAME}\n\n${text}`, delivery })
    },
  }
}

export class TransientError extends Error {}

type Message = { id?: string; type?: string; content?: Array<{ type?: string; text?: string }> }

function messageText(message: Message): string {
  return (message.content ?? [])
    .filter((part) => part?.type === "text")
    .map((part) => part.text ?? "")
    .join("\n")
}

export function extractAssistantText(messages: readonly unknown[]): { id: string; text: string } | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i] as Message
    if (message?.type === "assistant" && message.id) {
      return { id: message.id, text: messageText(message) }
    }
  }
  return undefined
}

/**
 * The assistant reply that answers `promptText`: the first assistant message
 * after the last user message carrying exactly that text. The invoking session
 * is the worker, so the user can interject mid-run — their message and its
 * reply land between factory turns — and the last assistant message alone
 * would then be the wrong one. Falls back to the last assistant message when
 * the prompt is not found in the context (hosts that reshape injected text).
 */
export function extractReplyAfter(messages: readonly unknown[], promptText: string): { id: string; text: string } | undefined {
  let at = -1
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i] as Message
    if (message?.type === "user" && messageText(message) === promptText) {
      at = i
      break
    }
  }
  if (at === -1) return extractAssistantText(messages)
  for (let i = at + 1; i < messages.length; i++) {
    const message = messages[i] as Message
    if (message?.type === "assistant" && message.id) {
      return { id: message.id, text: messageText(message) }
    }
  }
  return undefined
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
export async function promptAndExtract(api: SessionApi, sessionID: string, text: string, options: PromptOptions): Promise<string> {
  let lastError: unknown
  for (let attempt = 0; attempt <= options.retries; attempt++) {
    if (attempt > 0) await sleep(options.backoffMs * 2 ** (attempt - 1))
    try {
      const input: Record<string, unknown> = { sessionID, text }
      if (options.delivery) input.delivery = options.delivery
      await api.prompt(input)
      await api.wait({ sessionID })
      const messages = await api.context({ sessionID })
      const reply = extractReplyAfter(messages, text)
      if (!reply) throw new TransientError("session produced no assistant reply")
      return reply.text
    } catch (error) {
      lastError = error
    }
  }
  throw new TransientError(`session failed after ${options.retries} transient retries: ${String(lastError)}`)
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))
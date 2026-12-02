/** Transcript reading for one turn: its message window, its assistant reply and its outcome. */

import type { TranscriptMessage } from "./sessionShapes.ts"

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

/** The provider finish reason of a reply its content filter withheld. */
const CONTENT_FILTER_FINISH = "content-filter"

/**
 * Provider finish reasons that mark an incomplete reply: the output was cut at
 * the token limit or withheld by a content filter. "unknown" and an absent
 * reason stay accepted, since some providers never report one.
 */
const TRUNCATED_FINISHES: ReadonlySet<string> = new Set(["length", CONTENT_FILTER_FINISH])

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

export type { AssistantReply, Message }
export {
  CONTENT_FILTER_FINISH,
  extractAssistantText,
  extractReplyAfter,
  messageOutcome,
  TRUNCATED_FINISHES,
  turnWindow,
}

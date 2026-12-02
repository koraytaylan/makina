/** The Messages API's wire shapes as the scripted model speaks them: its streamed and whole replies. */

/** One tool call the script makes a role issue. */
interface ToolStep {
  readonly tool: string
  readonly input: Record<string, unknown>
  /** The name a received result is filed under. */
  readonly label?: string
}

const SSE_HEADERS = { "content-type": "text/event-stream", "cache-control": "no-cache" }
const JSON_HEADERS = { "content-type": "application/json" }
const USAGE = { inputTokens: 10, outputTokens: 5 }
const TOOL_ID_PREFIX = "toolu_scripted_"
const SNAKE_WORD = /_(?<letter>[a-z])/gu
const CAMEL_WORD = /[A-Z]/gu

/** `value` with every object key rewritten by `name`: the API's words are snake case, this file's are not. */
function withKeys(value: unknown, name: (key: string) => string): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => withKeys(item, name))
  }
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [name(key), withKeys(item, name)]),
    )
  }
  return value
}

/** A request's keys in this file's spelling. */
function fromWire(value: unknown): unknown {
  return withKeys(value, (key) =>
    key.replaceAll(SNAKE_WORD, (_, letter: string) => letter.toUpperCase()),
  )
}

/** A reply's keys in the API's spelling. */
function toWire(value: unknown): unknown {
  return withKeys(value, (key) =>
    key.replaceAll(CAMEL_WORD, (letter) => `_${letter.toLowerCase()}`),
  )
}

/** One server-sent event. */
function sseEvent(name: string, data: Record<string, unknown>): string {
  return `event: ${name}\ndata: ${JSON.stringify(toWire({ type: name, ...data }))}\n\n`
}

/** A message's opening block and delta: its text, or its one tool call. */
function contentEvents(id: string, step: ToolStep | string): string {
  if (typeof step === "string") {
    const opening = sseEvent("content_block_start", {
      index: 0,
      contentBlock: { type: "text", text: "" },
    })
    const text = sseEvent("content_block_delta", {
      index: 0,
      delta: { type: "text_delta", text: step },
    })
    return `${opening}${text}`
  }
  const opening = sseEvent("content_block_start", {
    index: 0,
    contentBlock: { type: "tool_use", id: `${TOOL_ID_PREFIX}${id}`, name: step.tool, input: {} },
  })
  const input = sseEvent("content_block_delta", {
    index: 0,
    delta: { type: "input_json_delta", partialJson: JSON.stringify(step.input) },
  })
  return `${opening}${input}`
}

/** The server-sent events of one assistant message. */
function streamBody(id: string, model: string | undefined, step: ToolStep | string): string {
  const message = {
    id,
    type: "message",
    role: "assistant",
    model,
    content: [],
    stopReason: null,
    stopSequence: null,
    usage: USAGE,
  }
  let reason = "tool_use"
  if (typeof step === "string") {
    reason = "end_turn"
  }
  const delta = { stopReason: reason, stopSequence: null }
  return [
    sseEvent("message_start", { message }),
    contentEvents(id, step),
    sseEvent("content_block_stop", { index: 0 }),
    sseEvent("message_delta", { delta, usage: USAGE }),
    sseEvent("message_stop", {}),
  ].join("")
}

/** The whole, unstreamed form of a plain text message. */
function plainMessage(model: string | undefined, text: string): string {
  return JSON.stringify(
    toWire({
      id: "msg_plain",
      type: "message",
      role: "assistant",
      model,
      content: [{ type: "text", text }],
      stopReason: "end_turn",
      stopSequence: null,
      usage: USAGE,
    }),
  )
}

export type { ToolStep }
export { fromWire, JSON_HEADERS, plainMessage, SSE_HEADERS, streamBody, TOOL_ID_PREFIX }

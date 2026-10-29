/**
 * Bounds the conversation a factory role sends with each model request by
 * clearing its oldest tool outputs. Long role turns otherwise resend every file
 * read and command output on every step, so latency and spend grow with the
 * square of the turn length; a cleared output can simply be requested again.
 */

interface ToolOutput {
  message: number
  part: number
  id: string
  bytes: number
}

interface ToolResultPart {
  type: "tool-result"
  id: string
  result: unknown
}

const CLEARED_NOTE =
  "[makina cleared this earlier tool output to keep the conversation bounded; run the tool again if you still need it]"
const CLEARED_RESULT = { type: "text", value: CLEARED_NOTE }
const CLEARED_RESULT_BYTES = Buffer.byteLength(JSON.stringify(CLEARED_RESULT))

function isToolResult(part: unknown): part is ToolResultPart {
  return (
    typeof part === "object" &&
    part !== null &&
    (part as { type?: unknown }).type === "tool-result" &&
    typeof (part as { id?: unknown }).id === "string"
  )
}

/** A message's content parts; text-only content has none. */
function contentParts(content: unknown): unknown[] {
  if (Array.isArray(content)) {
    return content
  }
  return []
}

/** Every tool output in request order, with the UTF-8 size of its result. */
function toolOutputs(messages: RequestMessage[]): ToolOutput[] {
  const outputs: ToolOutput[] = []
  for (const [message, { content }] of messages.entries()) {
    for (const [part, value] of contentParts(content).entries()) {
      if (isToolResult(value)) {
        const bytes = Buffer.byteLength(JSON.stringify(value.result))
        outputs.push({ message, part, id: value.id, bytes })
      }
    }
  }
  return outputs
}

/**
 * A shallow copy of `value` with `changes` applied that keeps its prototype, so
 * a host message or part built from a schema class stays an instance of it.
 */
function withChanges<T extends object>(value: T, changes: Partial<T>): T {
  return Object.assign(Object.create(Object.getPrototypeOf(value)) as T, value, changes)
}

/** Replace one tool output's result with the cleared note, copying its message and part. */
function clearOutput(messages: RequestMessage[], output: ToolOutput): void {
  const message = messages[output.message] as RequestMessage
  const content = [...(message.content as object[])]
  content[output.part] = withChanges(content[output.part] as { result?: unknown }, {
    result: CLEARED_RESULT,
  })
  messages[output.message] = withChanges(message, { content })
}

/** Most recent tool outputs always sent verbatim: the ones a role is still acting on. */
export const KEPT_RECENT_TOOL_OUTPUTS = 8

/** UTF-8 bytes of request messages (about 120k tokens) beyond which old tool outputs are cleared. */
export const CONTEXT_CLEAR_TRIGGER_BYTES = 480_000

/**
 * UTF-8 bytes of request messages (about 60k tokens) one clearing pass reduces
 * to, so clearing, which invalidates the provider's cached prefix, stays rare.
 */
export const CONTEXT_CLEAR_TARGET_BYTES = 240_000

/** What a cleared tool output is replaced with. */
export const CLEARED_TOOL_OUTPUT = CLEARED_NOTE

/** The structural part of a request message this module reads and rewrites. */
export interface RequestMessage {
  content: unknown
}

/**
 * Clear, in place, every tool output already in `cleared` and, once the
 * request exceeds {@link CONTEXT_CLEAR_TRIGGER_BYTES}, the oldest further
 * outputs until it is within {@link CONTEXT_CLEAR_TARGET_BYTES}, never touching
 * the {@link KEPT_RECENT_TOOL_OUTPUTS} most recent outputs or any other part.
 * `cleared` holds tool call ids, so the same outputs stay cleared on every
 * later request of the turn and the cached request prefix only changes when a
 * new clearing pass runs; ids a host compaction removed simply no longer match.
 */
export function clearOldToolOutputs(messages: RequestMessage[], cleared: Set<string>): void {
  const outputs = toolOutputs(messages)
  const clearable = outputs.slice(0, Math.max(0, outputs.length - KEPT_RECENT_TOOL_OUTPUTS))
  let bytes = Buffer.byteLength(JSON.stringify(messages))
  for (const output of clearable) {
    if (cleared.has(output.id)) {
      bytes -= output.bytes - CLEARED_RESULT_BYTES
      clearOutput(messages, output)
    }
  }
  if (bytes <= CONTEXT_CLEAR_TRIGGER_BYTES) {
    return
  }
  for (const output of clearable) {
    if (bytes <= CONTEXT_CLEAR_TARGET_BYTES) {
      return
    }
    if (!cleared.has(output.id)) {
      cleared.add(output.id)
      bytes -= output.bytes - CLEARED_RESULT_BYTES
      clearOutput(messages, output)
    }
  }
}

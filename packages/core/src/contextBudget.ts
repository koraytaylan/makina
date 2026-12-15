/**
 * Bounds the conversation a factory role sends with each model request by
 * clearing its oldest tool outputs and the plain-text reasoning of its older
 * steps. Long role turns otherwise resend every file read, command output and
 * thought on every step, so latency and spend grow with the square of the turn
 * length; a cleared output can simply be requested again, and the role's reply
 * text and tool calls stay verbatim.
 */
import { isPlainRecord } from "./record.ts"
import { sha256Hex } from "./sha256.ts"

/** One clearable part of a request, located by message and part index. */
interface ClearablePart {
  message: number
  part: number
  /** Stable across requests of a turn: a tool call id, or a reasoning text's hash. */
  key: string
  bytes: number
  kind: "tool-result" | "reasoning"
}

const CLEARED_NOTE =
  "[makina cleared this earlier tool output to keep the conversation bounded; run the tool again if you still need it]"
const CLEARED_RESULT = { type: "text", value: CLEARED_NOTE }
const CLEARED_RESULT_BYTES = Buffer.byteLength(JSON.stringify(CLEARED_RESULT))
const CLEARED_REASONING_NOTE =
  "[makina cleared this earlier reasoning to keep the conversation bounded]"
const CLEARED_REASONING_BYTES = Buffer.byteLength(JSON.stringify(CLEARED_REASONING_NOTE))

/** The payload field each clearable kind's cleared note replaces. */
const CLEARED_PAYLOADS: Record<ClearablePart["kind"], object> = {
  "tool-result": { result: CLEARED_RESULT },
  reasoning: { text: CLEARED_REASONING_NOTE },
}

/** The only provider metadata a plain-text reasoning part may carry: the field it is replayed in. */
const PLAIN_REASONING_METADATA_KEYS = new Set(["reasoningField"])

function isToolResult(part: unknown): part is { id: string; result: unknown } {
  return (
    isPlainRecord(part) &&
    part.type === "tool-result" &&
    typeof part.id === "string" &&
    part.result !== undefined
  )
}

/**
 * A reasoning part whose text the provider does not verify: no encrypted
 * payload and no provider metadata beyond its replay field. Signed, encrypted
 * or structured reasoning (whose details replay the text) is never touched.
 */
function isPlainReasoning(part: unknown): part is { text: string } {
  if (!(isPlainRecord(part) && part.type === "reasoning" && typeof part.text === "string")) {
    return false
  }
  if (part.encrypted !== undefined) {
    return false
  }
  const metadata = part.providerMetadata
  if (metadata === undefined) {
    return true
  }
  return (
    isPlainRecord(metadata) &&
    Object.values(metadata).every(
      (entry) =>
        isPlainRecord(entry) &&
        Object.keys(entry).every((key) => PLAIN_REASONING_METADATA_KEYS.has(key)),
    )
  )
}

/** A message's content parts; text-only content has none. */
function contentParts(content: unknown): unknown[] {
  if (Array.isArray(content)) {
    return content
  }
  return []
}

const cachedSizes = new WeakMap<object, { readonly key: string; readonly bytes: number }>()

/** The clearable part `value` is, if any, sized by the UTF-8 bytes clearing it removes. */
function clearablePart(value: unknown, message: number, part: number): ClearablePart | undefined {
  if (typeof value !== "object" || value === null) {
    return undefined
  }
  const hit = cachedSizes.get(value)
  if (hit !== undefined) {
    let kind: ClearablePart["kind"] = "tool-result"
    if (hit.key.startsWith("reasoning:")) {
      kind = "reasoning"
    }
    return { message, part, key: hit.key, bytes: hit.bytes, kind }
  }
  if (isToolResult(value)) {
    const serialized: string | undefined = JSON.stringify(value.result)
    if (serialized === undefined) {
      return undefined
    }
    const bytes = Buffer.byteLength(serialized) - CLEARED_RESULT_BYTES
    cachedSizes.set(value, { key: value.id, bytes })
    return { message, part, key: value.id, bytes, kind: "tool-result" }
  }
  if (isPlainReasoning(value)) {
    const bytes = Buffer.byteLength(JSON.stringify(value.text)) - CLEARED_REASONING_BYTES
    const key = `reasoning:${sha256Hex(value.text)}`
    cachedSizes.set(value, { key, bytes })
    return { message, part, key, bytes, kind: "reasoning" }
  }
  return undefined
}

/** Every part in request order whose clearing shrinks the request. */
function clearableParts(messages: RequestMessage[]): ClearablePart[] {
  const parts: ClearablePart[] = []
  for (const [message, { content }] of messages.entries()) {
    for (const [part, value] of contentParts(content).entries()) {
      const clearable = clearablePart(value, message, part)
      // A part shorter than its note would only grow the request.
      if (clearable && clearable.bytes > 0) {
        parts.push(clearable)
      }
    }
  }
  return parts
}

/**
 * A shallow copy of `value` with `changes` applied that keeps its prototype, so
 * a host message or part built from a schema class stays an instance of it.
 */
function withChanges<T extends object>(value: T, changes: Partial<T>): T {
  return Object.assign(Object.create(Object.getPrototypeOf(value)) as T, value, changes)
}

/** Replace one part's payload with its cleared note, copying its message and part. */
function clearPart(messages: RequestMessage[], clearable: ClearablePart): void {
  const message = messages[clearable.message] as RequestMessage
  const content = [...(message.content as object[])]
  const changes = CLEARED_PAYLOADS[clearable.kind]
  content[clearable.part] = withChanges(content[clearable.part] as object, changes)
  messages[clearable.message] = withChanges(message, { content })
}

/** The parts never cleared: the most recent `kept` of each kind, which a role is still acting on. */
function protectedRecent(parts: ClearablePart[]): Set<ClearablePart> {
  const recent = (kind: ClearablePart["kind"], kept: number) =>
    parts.filter((part) => part.kind === kind).slice(-kept)
  return new Set([
    ...recent("tool-result", KEPT_RECENT_TOOL_OUTPUTS),
    ...recent("reasoning", KEPT_RECENT_REASONING_PARTS),
  ])
}

/** Most recent tool outputs always sent verbatim: the ones a role is still acting on. */
export const KEPT_RECENT_TOOL_OUTPUTS = 8

/** Most recent plain-text reasoning parts always sent verbatim: the role's current line of thought. */
export const KEPT_RECENT_REASONING_PARTS = 4

/** UTF-8 bytes of request messages (about 120k tokens) beyond which old parts are cleared. */
export const CONTEXT_CLEAR_TRIGGER_BYTES = 480_000

/**
 * UTF-8 bytes of request messages (about 60k tokens) one clearing pass reduces
 * to, so clearing, which invalidates the provider's cached prefix, stays rare.
 */
export const CONTEXT_CLEAR_TARGET_BYTES = 240_000

/** What a cleared tool output is replaced with. */
export const CLEARED_TOOL_OUTPUT = CLEARED_NOTE

/** What the text of cleared reasoning is replaced with. */
export const CLEARED_REASONING = CLEARED_REASONING_NOTE

/** The structural part of a request message this module reads and rewrites. */
export interface RequestMessage {
  content: unknown
}

/**
 * Clear, in place, every part already in `cleared` and, once the request
 * exceeds {@link CONTEXT_CLEAR_TRIGGER_BYTES}, the oldest further tool outputs
 * and plain-text reasoning parts, in request order, until it is within
 * {@link CONTEXT_CLEAR_TARGET_BYTES}, never touching the
 * {@link KEPT_RECENT_TOOL_OUTPUTS} most recent outputs, the
 * {@link KEPT_RECENT_REASONING_PARTS} most recent reasoning parts or any other
 * part. `cleared` holds tool call ids and reasoning text hashes, so the same
 * parts stay cleared on every later request of the turn and the cached request
 * prefix only changes when a new clearing pass runs; keys a host compaction
 * removed simply no longer match.
 */
export function clearOldContext(messages: RequestMessage[], cleared: Set<string>): void {
  let bytes = Buffer.byteLength(JSON.stringify(messages))
  if (cleared.size === 0 && bytes <= CONTEXT_CLEAR_TRIGGER_BYTES) {
    return
  }
  const parts = clearableParts(messages)
  const kept = protectedRecent(parts)
  const clearable = parts.filter((part) => !kept.has(part))
  for (const part of clearable) {
    if (cleared.has(part.key)) {
      bytes -= part.bytes
      clearPart(messages, part)
    }
  }
  if (bytes <= CONTEXT_CLEAR_TRIGGER_BYTES) {
    return
  }
  for (const part of clearable) {
    if (bytes <= CONTEXT_CLEAR_TARGET_BYTES) {
      return
    }
    if (!cleared.has(part.key)) {
      cleared.add(part.key)
      bytes -= part.bytes
      clearPart(messages, part)
    }
  }
}

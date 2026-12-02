import { jsonSpans, parseJsonText } from "./jsonSpans.ts"
import { isPlainRecord } from "./record.ts"

/** A whole-line ``` or ```json fence; its content starts right after the opening line's newline. */
const JSON_FENCE = /^```(?:json)?[^\S\n]*\r?\n(?<content>[\s\S]*?)^```[^\S\n]*$/gmu
// Distinguish object fields (including incomplete competing payloads) from prose brace expansions.
const JSON_OBJECT_START = /\{\s*(?:"|\}|[\w$]+\s*:)/u

/** One fenced block of a reply: the whole fence's bounds and its content's bounds, as offsets. */
interface JsonFence {
  start: number
  end: number
  contentStart: number
  contentEnd: number
}

/**
 * Every fence {@link structuredReply} counts, in order. The single fence
 * definition, so callers that strip fences see exactly the fences it judges.
 */
function jsonFences(text: string): JsonFence[] {
  return [...text.matchAll(JSON_FENCE)].map((fence) => {
    const [whole, content = ""] = fence
    // The opening line holds no newline before its own, so the first one ends it.
    const contentStart = fence.index + whole.indexOf("\n") + 1
    return {
      start: fence.index,
      end: fence.index + whole.length,
      contentStart,
      contentEnd: contentStart + content.length,
    }
  })
}

function replyPayload(text: string): unknown {
  const fences = jsonFences(text)
  if (fences.length > 1) {
    return null
  }
  const whole = parseJsonText(text)
  if (whole !== undefined) {
    return whole
  }
  const [fence] = fences
  if (fence) {
    const outside = text.slice(0, fence.start) + text.slice(fence.end)
    if (JSON_OBJECT_START.test(outside)) {
      return null
    }
    return parseJsonText(text.slice(fence.contentStart, fence.contentEnd))
  }
  const spans = jsonSpans(text).filter(([candidateStart, candidateEnd]) =>
    JSON_OBJECT_START.test(text.slice(candidateStart, candidateEnd)),
  )
  if (spans.length !== 1) {
    return null
  }
  const [start, end] = spans[0]
  if (JSON_OBJECT_START.test(text.slice(0, start) + text.slice(end))) {
    return null
  }
  return parseJsonText(text.slice(start, end))
}

/** Read exactly one complete JSON object in a reply, fenced or not; ambiguous decisions fail closed. */
function structuredReply(text: string): Record<string, unknown> | null {
  try {
    const raw = replyPayload(text.trim())
    if (isPlainRecord(raw)) {
      return raw
    }
    return null
  } catch {
    return null
  }
}

export { jsonFences, structuredReply }

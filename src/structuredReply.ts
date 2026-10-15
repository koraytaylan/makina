import { jsonSpans } from "./jsonSpans.ts"

const JSON_FENCE = /^```(?:json)?[^\S\n]*\r?\n([\s\S]*?)^```[^\S\n]*$/gmu
// Distinguish object fields (including incomplete competing payloads) from prose brace expansions.
const JSON_OBJECT_START = /\{\s*(?:"|\}|[\w$]+\s*:)/u

function replyPayload(text: string): unknown {
  const fences = [...text.matchAll(JSON_FENCE)]
  if (fences.length > 1) return null
  try {
    return JSON.parse(text)
  } catch {
    const fence = fences[0]
    if (fence) {
      const outside = text.slice(0, fence.index) + text.slice(fence.index + fence[0].length)
      if (JSON_OBJECT_START.test(outside)) return null
      return JSON.parse(fence[1])
    }
    const spans = jsonSpans(text).filter(([candidateStart, candidateEnd]) =>
      JSON_OBJECT_START.test(text.slice(candidateStart, candidateEnd)),
    )
    if (spans.length !== 1) return null
    const [start, end] = spans[0]
    if (JSON_OBJECT_START.test(text.slice(0, start) + text.slice(end))) return null
    return JSON.parse(text.slice(start, end))
  }
}

/** Read exactly one complete JSON object in a reply, fenced or not; ambiguous decisions fail closed. */
export function structuredReply(text: string): Record<string, unknown> | null {
  try {
    const raw = replyPayload(text.trim())
    return raw && typeof raw === "object" && !Array.isArray(raw)
      ? (raw as Record<string, unknown>)
      : null
  } catch {
    return null
  }
}

import { jsonSpans } from "./jsonSpans.ts"

const OBJECT_DELIMITER = /[{}]/u
const JSON_FENCE = /^```(?:json)?[^\S\n]*\r?\n([\s\S]*?)^```[^\S\n]*$/gmu

function replyPayload(text: string): unknown {
  if ([...text.matchAll(JSON_FENCE)].length > 1) return null
  try {
    return JSON.parse(text)
  } catch {
    const spans = jsonSpans(text)
    if (spans.length !== 1) return null
    const [start, end] = spans[0]
    if (OBJECT_DELIMITER.test(text.slice(0, start) + text.slice(end))) return null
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

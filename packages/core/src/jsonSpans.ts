/** Marks an index from which no closing brace is reached before the end of the text. */
const UNMATCHED = -1

/**
 * For each index of `text`, and for its end, the index of the brace that closes an object left open
 * before it, read from there outside any string, or {@link UNMATCHED}; braces and escapes inside JSON
 * strings are ignored. One pass from the end derives each answer from the ones after it, so the work
 * is linear in the text however many of its braces never close.
 */
function closingBraces(text: string): Int32Array {
  const outside = new Int32Array(text.length + 1).fill(UNMATCHED)
  // The same answer for a read that starts inside a string, and for one that starts after a backslash there.
  let inString = UNMATCHED
  let escaped = UNMATCHED
  for (let index = text.length - 1; index >= 0; index -= 1) {
    const character = text[index]
    const next = outside[index + 1]
    const nextInString = inString
    if (character === "\\") {
      inString = escaped
    } else if (character === '"') {
      inString = next
    }
    escaped = nextInString
    let here = next
    if (character === '"') {
      here = nextInString
    } else if (character === "}") {
      here = index
    } else if (character === "{" && next !== UNMATCHED) {
      // The nested object closes at `next`; this one closes where a read after it does.
      here = outside[next + 1]
    }
    outside[index] = here
  }
  return outside
}

/** A half-open `[start, end)` range of text holding one balanced `{...}` span. */
export type JsonSpan = readonly [number, number]

/**
 * Every balanced top-level `{...}` span in `text`, in order. An opening brace that
 * never closes (for example a stray `{` in prose) is treated as prose, and scanning
 * resumes after it, so it cannot hide a later complete object.
 */
export function jsonSpans(text: string): JsonSpan[] {
  const spans: JsonSpan[] = []
  const closes = closingBraces(text)
  let open = text.indexOf("{")
  while (open >= 0) {
    const close = closes[open + 1]
    if (close === UNMATCHED) {
      open = text.indexOf("{", open + 1)
    } else {
      spans.push([open, close + 1])
      open = text.indexOf("{", close + 1)
    }
  }
  return spans
}

/**
 * Parses a whole text as JSON, keeping the SyntaxError when it is not JSON so a caller can
 * report its cause. Only a SyntaxError means "not JSON"; any other failure propagates.
 */
export function parseJsonTextOrError(text: string): { value: unknown } | { error: SyntaxError } {
  try {
    return { value: JSON.parse(text) }
  } catch (error) {
    if (error instanceof SyntaxError) {
      return { error }
    }
    throw error
  }
}

/**
 * Parses a whole text as JSON, or undefined when it is not JSON. Only a SyntaxError means
 * "not JSON"; any other failure propagates. JSON never yields undefined, so the result is unambiguous.
 */
export function parseJsonText(text: string): unknown {
  const parsed = parseJsonTextOrError(text)
  if ("error" in parsed) {
    return undefined
  }
  return parsed.value
}

/**
 * Parse one balanced span as JSON, or undefined when it is not valid JSON. A span
 * always starts with `{`, so a successful parse is never itself undefined.
 */
export function parseJsonSpan(text: string, [start, end]: JsonSpan): unknown {
  return parseJsonText(text.slice(start, end))
}

/**
 * Whether `raw` holds, at any depth, a non-array object satisfying `predicate`.
 * Arrays are traversed but never tested themselves; an explicit stack keeps deeply
 * nested input from exhausting the call stack.
 */
export function someNestedRecord(
  raw: unknown,
  predicate: (record: Record<string, unknown>) => boolean,
): boolean {
  const pending: unknown[] = [raw]
  while (pending.length > 0) {
    const node = pending.pop()
    if (!(typeof node !== "object" || node === null)) {
      if (!Array.isArray(node) && predicate(node as Record<string, unknown>)) {
        return true
      }
      for (const child of Object.values(node)) {
        pending.push(child)
      }
    }
  }
  return false
}

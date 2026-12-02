/** Marks an opening brace whose object never closes before the end of the text. */
const UNMATCHED = -1

/** One open brace being scanned; braces and escapes inside JSON strings are ignored. */
interface BraceFrame {
  start: number
  index: number
  inString: boolean
  escaped: boolean
}

/** Advance a frame over one string character, tracking escapes and the closing quote. */
function scanStringCharacter(frame: BraceFrame, character: string): void {
  if (frame.escaped) {
    frame.escaped = false
  } else if (character === "\\") {
    frame.escaped = true
  } else if (character === '"') {
    frame.inString = false
  }
}

/**
 * Scan one frame until it closes, hits an unknown nested brace, or reaches the end.
 * Returns the closing index, {@link UNMATCHED}, or undefined when the nested brace at
 * `frame.index` must be resolved first.
 */
function scanFrame(
  text: string,
  frame: BraceFrame,
  closes: Map<number, number>,
): number | undefined {
  while (frame.index < text.length) {
    const character = text[frame.index]
    if (frame.inString) {
      scanStringCharacter(frame, character)
    } else if (character === '"') {
      frame.inString = true
    } else if (character === "}") {
      return frame.index
    } else if (character === "{") {
      const nested = closes.get(frame.index)
      if (nested === undefined) {
        return undefined
      }
      if (nested === UNMATCHED) {
        return UNMATCHED
      }
      frame.index = nested
    }
    frame.index += 1
  }
  return UNMATCHED
}

/**
 * The index of the brace closing the object opened at `open`, or {@link UNMATCHED}.
 * Nested objects start from the same fresh state as a top-level scan, so their
 * results are memoized in `closes` and every brace is resolved at most once;
 * an explicit stack keeps deeply nested input from exhausting the call stack.
 */
function closingBrace(text: string, open: number, closes: Map<number, number>): number {
  const known = closes.get(open)
  if (known !== undefined) {
    return known
  }
  const stack: BraceFrame[] = []
  let frame: BraceFrame = { start: open, index: open + 1, inString: false, escaped: false }
  let outermost: number | undefined
  while (outermost === undefined) {
    const close = scanFrame(text, frame, closes)
    if (close === undefined) {
      stack.push(frame)
      frame = { start: frame.index, index: frame.index + 1, inString: false, escaped: false }
    } else {
      closes.set(frame.start, close)
      const parent = stack.pop()
      if (parent) {
        // The parent rescans the nested brace and now finds its memoized result.
        frame = parent
      } else {
        outermost = close
      }
    }
  }
  return outermost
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
  const closes = new Map<number, number>()
  let open = text.indexOf("{")
  while (open >= 0) {
    const close = closingBrace(text, open, closes)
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

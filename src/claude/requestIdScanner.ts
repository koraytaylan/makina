/**
 * Reads the top-level request id of a JSON-RPC line as its characters stream past, so an
 * over-cap line can be answered under its own id without buffering it. String and nesting
 * state follow the JSON grammar: an "id" inside a string, a nested object or an array never
 * counts, and only a top-level key spelled "id" with a bounded, valid id value does.
 */

import type { JsonRpcId } from "./contract.ts"

/** Longest raw token kept for a top-level key or id value; a longer token is never an id. */
const MAX_ID_TOKEN_CHARS = 128

/** Where the scanner sits in the top-level object. */
type ScanPhase = "outside" | "key" | "colon" | "value" | "separator" | "ignored"

/** Why the scanner is inside a string: a top-level key, a top-level value, or anything nested. */
type StringRole = "key" | "value" | "nested"

/** The scanner's mutable state for one line. */
interface ScanState {
  depth: number
  phase: ScanPhase
  key: string | undefined
  idSeen: boolean
  idValue: JsonRpcId
  inString: boolean
  escaped: boolean
  stringRole: StringRole
  literal: boolean
  capture: boolean
  raw: string
  overflow: boolean
}

/** Consumes a line's characters in order; the id is known once `id` is no longer null-by-default. */
interface IdScanner {
  /** Consumes the next characters of the line; once the id is known the rest is skipped. */
  readonly feed: (chunk: string) => void
  /** The first top-level "id" member when it is a valid JSON-RPC id, otherwise null. */
  readonly id: () => JsonRpcId
}

/** Creates a scanner for one line. */
function createIdScanner(): IdScanner {
  const state: ScanState = {
    depth: 0,
    phase: "outside",
    key: undefined,
    idSeen: false,
    idValue: null,
    inString: false,
    escaped: false,
    stringRole: "nested",
    literal: false,
    capture: false,
    raw: "",
    overflow: false,
  }
  return {
    feed: (chunk) => {
      for (const char of chunk) {
        if (state.idSeen) {
          return
        }
        scanChar(state, char)
      }
    },
    id: () => {
      if (state.idSeen) {
        return state.idValue
      }
      return null
    },
  }
}

/** The top-level request id of a line, read without parsing the line; null when it has none. */
function scanTopLevelId(text: string): JsonRpcId {
  const scanner = createIdScanner()
  scanner.feed(text)
  return scanner.id()
}

/** Routes one character: inside a string or a bare literal first, otherwise as structure. */
function scanChar(state: ScanState, char: string): void {
  if (state.inString) {
    scanStringChar(state, char)
    return
  }
  if (state.literal) {
    if (!isLiteralEnd(char)) {
      captureChar(state, char)
      return
    }
    finishValue(state)
  }
  if (!isWhitespace(char)) {
    scanStructure(state, char)
  }
}

/** Consumes one character of a string, ending it at its unescaped quote. */
function scanStringChar(state: ScanState, char: string): void {
  captureChar(state, char)
  if (state.escaped) {
    state.escaped = false
    return
  }
  if (char === "\\") {
    state.escaped = true
    return
  }
  if (char !== '"') {
    return
  }
  state.inString = false
  if (state.stringRole === "key") {
    finishKey(state)
  } else if (state.stringRole === "value") {
    finishValue(state)
  }
}

/** Scans one structural character outside any string or literal. */
function scanStructure(state: ScanState, char: string): void {
  if (state.phase === "outside") {
    startObject(state, char)
  } else if (state.phase === "ignored") {
    if (char === '"') {
      startString(state, "nested")
    }
  } else if (state.depth > 1) {
    scanNested(state, char)
  } else {
    scanMember(state, char)
  }
}

/** Starts the top-level object; anything else at the top level is not a request object. */
function startObject(state: ScanState, char: string): void {
  if (char === "{") {
    state.depth = 1
    state.phase = "key"
    return
  }
  state.phase = "ignored"
  if (char === '"') {
    startString(state, "nested")
  }
}

/** Tracks strings and nesting inside a top-level value, returning to the separator phase on close. */
function scanNested(state: ScanState, char: string): void {
  if (char === '"') {
    startString(state, "nested")
  } else if (char === "{" || char === "[") {
    state.depth += 1
  } else if (char === "}" || char === "]") {
    state.depth -= 1
    if (state.depth === 1) {
      state.phase = "separator"
    }
  }
}

/** Scans one character of the top-level object's member grammar. */
function scanMember(state: ScanState, char: string): void {
  if (state.phase === "key") {
    if (char === '"') {
      startString(state, "key")
    } else if (char === "}") {
      closeObject(state)
    }
  } else if (state.phase === "colon") {
    if (char === ":") {
      state.phase = "value"
    }
  } else if (state.phase === "value") {
    scanValue(state, char)
  } else if (state.phase === "separator") {
    if (char === ",") {
      state.phase = "key"
    } else if (char === "}") {
      closeObject(state)
    }
  }
}

/** Starts a top-level value: a string, a container (which records a null id) or a bare literal. */
function scanValue(state: ScanState, char: string): void {
  if (char === '"') {
    startString(state, "value")
  } else if (char === "{" || char === "[") {
    recordId(state, null)
    state.depth = 2
    state.phase = "container"
  } else {
    startLiteral(state, char)
  }
}

/** Starts a string, capturing its raw text only when it is a top-level key or an id value. */
function startString(state: ScanState, role: StringRole): void {
  state.inString = true
  state.stringRole = role
  state.capture = role === "key" || (role === "value" && state.key === "id")
  if (state.capture) {
    collect(state, '"')
  }
}

/** Starts a bare literal value, capturing it only when it is an id value. */
function startLiteral(state: ScanState, char: string): void {
  state.literal = true
  state.capture = state.key === "id"
  if (state.capture) {
    collect(state, char)
  }
}

/** Ends the top-level object; nothing after it is read as a request member. */
function closeObject(state: ScanState): void {
  state.depth = 0
  state.phase = "ignored"
}

/** Records the finished top-level key, then expects its colon. */
function finishKey(state: ScanState): void {
  state.key = capturedKey(state)
  resetCapture(state)
  state.phase = "colon"
}

/** The key a captured key token spells; undefined when it overflowed or is not a JSON string. */
function capturedKey(state: ScanState): string | undefined {
  if (state.overflow) {
    return undefined
  }
  return keyOf(state.raw)
}

/** Records the finished top-level value when it was captured, then expects a separator. */
function finishValue(state: ScanState): void {
  if (state.capture) {
    recordId(state, capturedId(state))
  }
  resetCapture(state)
  state.phase = "separator"
}

/** The id a captured value token spells; null when it overflowed or is not a valid id. */
function capturedId(state: ScanState): JsonRpcId {
  if (state.overflow) {
    return null
  }
  return idOf(state.raw)
}

/** Captures one character of the current token when a capture is active. */
function captureChar(state: ScanState, char: string): void {
  if (state.capture) {
    collect(state, char)
  }
}

/** Appends one character to the captured token, marking an overflow past its bound. */
function collect(state: ScanState, char: string): void {
  if (state.raw.length < MAX_ID_TOKEN_CHARS) {
    state.raw += char
  } else {
    state.overflow = true
  }
}

/** Clears the current token's capture. */
function resetCapture(state: ScanState): void {
  state.capture = false
  state.literal = false
  state.raw = ""
  state.overflow = false
}

/** Records the first top-level id member; later members and non-id keys are ignored. */
function recordId(state: ScanState, value: JsonRpcId): void {
  if (state.key === "id" && !state.idSeen) {
    state.idSeen = true
    state.idValue = value
  }
}

/** Whether a character ends a bare literal value: a delimiter or whitespace. */
function isLiteralEnd(char: string): boolean {
  return char === "," || char === "}" || char === "]" || isWhitespace(char)
}

/** JSON insignificant whitespace. */
function isWhitespace(char: string): boolean {
  return char === " " || char === "\t" || char === "\r" || char === "\n"
}

/** The member key a captured key token spells, or undefined when it is not a JSON string. */
function keyOf(raw: string): string | undefined {
  const token = parseCapturedToken(raw)
  if (token === undefined || typeof token.value !== "string") {
    return undefined
  }
  return token.value
}

/** The id a captured value token spells, or null when it is not a valid JSON-RPC id. */
function idOf(raw: string): JsonRpcId {
  const token = parseCapturedToken(raw)
  if (token === undefined || !isWireId(token.value)) {
    return null
  }
  return token.value
}

/** Parses one captured token; undefined when it is not JSON (a SyntaxError), never for any other failure. */
function parseCapturedToken(raw: string): { readonly value: unknown } | undefined {
  try {
    return { value: JSON.parse(raw) }
  } catch (error) {
    if (error instanceof SyntaxError) {
      return undefined
    }
    throw error
  }
}

/** Whether a parsed value is an id a reply can carry: a string, a finite number or null. */
function isWireId(value: unknown): value is JsonRpcId {
  if (typeof value === "number") {
    return Number.isFinite(value)
  }
  return value === null || typeof value === "string"
}

export { createIdScanner, type IdScanner, scanTopLevelId }

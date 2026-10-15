/** Brace scanner state that excludes escaped quotes and braces inside JSON strings. */
interface JsonScanState {
  depth: number
  start: number
  inString: boolean
  escaped: boolean
}

function scanStringCharacter(state: JsonScanState, character: string): void {
  if (state.escaped) {
    state.escaped = false
  } else if (character === "\\") {
    state.escaped = true
  } else if (character === '"') {
    state.inString = false
  }
}

function scanBraceCharacter(
  state: JsonScanState,
  character: string,
  index: number,
  spans: [number, number][],
): void {
  if (character === "{") {
    if (state.depth === 0) {
      state.start = index
    }
    state.depth += 1
  } else if (character === "}" && state.depth > 0) {
    state.depth -= 1
    if (state.depth === 0 && state.start >= 0) {
      spans.push([state.start, index + 1])
      state.start = -1
    }
  }
}

/** Every balanced top-level `{...}` span in `text`, in order. */
export function jsonSpans(text: string): [number, number][] {
  const spans: [number, number][] = []
  const state: JsonScanState = { depth: 0, start: -1, inString: false, escaped: false }
  for (let i = 0; i < text.length; i++) {
    const character = text[i]
    if (state.inString) {
      scanStringCharacter(state, character)
      continue
    }
    if (character === '"' && state.depth > 0) {
      state.inString = true
    } else {
      scanBraceCharacter(state, character, i, spans)
    }
  }
  return spans
}

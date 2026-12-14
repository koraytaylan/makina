/**
 * The text bash keeps of an ANSI-C quote `$'...'`, which the static screen's normalised text (roleShellWords.ts)
 * holds in the quote's place. A quote has two readings, since bash 3.2, the system bash of macOS, reads some
 * escapes otherwise than a bash from 4.2 on: `\u` and `\U`, which it keeps as written, `\c?`, a `\c` before two
 * backslashes and a `\c` that ends the quote. In both, an escape read as a NUL ends the text bash keeps of its
 * quote, and the word goes on after the closing quote.
 */

/**
 * Sentinel standing for an unknown runtime value: not a shell glob, so unexpanded variables do not
 * trigger directory wildcard expansion while still separating paths cleanly.
 */
const UNKNOWN = "\ue002"
/** The ANSI-C escapes that stand for one fixed character, keyed by their letter. */
const ANSI_C_ESCAPES: ReadonlyMap<string, string> = new Map([
  ["a", "\x07"],
  ["b", "\b"],
  ["e", "\x1b"],
  ["E", "\x1b"],
  ["f", "\f"],
  ["n", "\n"],
  ["r", "\r"],
  ["t", "\t"],
  ["v", "\v"],
  ["\\", "\\"],
  ["'", "'"],
  ['"', '"'],
  ["?", "?"],
])
/** The hexadecimal digits a byte takes: an unbraced `\x` reads at most these, and a longer braced one keeps its last. */
const ANSI_C_BYTE_DIGITS = 2
const ANSI_C_SHORT_CODE_DIGITS = 4
const ANSI_C_LONG_CODE_DIGITS = 8
/** The ANSI-C escapes that name a Unicode code point, keyed by their letter, with the most hexadecimal digits each takes. */
const ANSI_C_CODE_POINT_DIGITS: ReadonlyMap<string, number> = new Map([
  ["u", ANSI_C_SHORT_CODE_DIGITS],
  ["U", ANSI_C_LONG_CODE_DIGITS],
])
/** The most octal digits an ANSI-C octal escape takes, including its first. */
const ANSI_C_OCTAL_DIGITS = 3
const HEX_RADIX = 16
const OCTAL_RADIX = 8
const HEX_DIGITS = /^[0-9a-fA-F]+/u
const OCTAL_DIGITS = /^[0-7]+/u
/** The highest Unicode code point an ANSI-C escape may decode to. */
const MAX_CODE_POINT = 0x10_ff_ff
/** How many values a byte holds: bash cuts an octal or hexadecimal escape to its low eight bits. */
const BYTE_VALUES = 0x1_00
/** How many control characters there are: `\cX` keeps the low five bits of the first byte of `X`. */
const CONTROL_VALUES = 0x20
/** The first byte value that is no ASCII character but part of a longer UTF-8 sequence. */
const FIRST_NON_ASCII_BYTE = 0x80
/** The delete character, which a bash from 4.2 on reads `\c?` as. */
const DELETE = "\x7f"
const UTF8 = new TextEncoder()

/** One decoded ANSI-C escape: its text, or undefined where bash reads a NUL, and the position after it. */
interface AnsiEscape {
  readonly text: string | undefined
  readonly end: number
}

/** The text of the byte bash cuts an escape's `code` to, or undefined for the NUL. */
function byteText(code: number): string | undefined {
  const byte = code % BYTE_VALUES
  if (byte === 0) {
    return undefined
  }
  return String.fromCodePoint(byte)
}

/**
 * Decodes the `\x` at `at`: one or two hexadecimal digits, or any number of them in braces, whose closing brace
 * may be missing. Without a digit an unbraced one stays as written and a braced one is a NUL.
 */
function byteEscape(body: string, at: number): AnsiEscape {
  if (body.charAt(at + 1) === "{") {
    const digits = HEX_DIGITS.exec(body.slice(at + 2))?.[0] ?? ""
    let end = at + 2 + digits.length
    if (body.charAt(end) === "}") {
      end += 1
    }
    return {
      text: byteText(Number.parseInt(`0${digits.slice(-ANSI_C_BYTE_DIGITS)}`, HEX_RADIX)),
      end,
    }
  }
  const digits = HEX_DIGITS.exec(body.slice(at + 1, at + 1 + ANSI_C_BYTE_DIGITS))?.[0]
  if (digits === undefined) {
    return { text: "\\x", end: at + 1 }
  }
  return { text: byteText(Number.parseInt(digits, HEX_RADIX)), end: at + 1 + digits.length }
}

/**
 * Decodes the `\u` or `\U` at `at`, of at most `maxDigits` hexadecimal digits. Bash 3.2 knows neither, so the
 * legacy reading keeps the escape as written, as either reading does one without a digit.
 */
function codePointEscape(body: string, at: number, maxDigits: number, legacy: boolean): AnsiEscape {
  let digits: string | undefined
  if (!legacy) {
    digits = HEX_DIGITS.exec(body.slice(at + 1, at + 1 + maxDigits))?.[0]
  }
  if (digits === undefined) {
    return { text: `\\${body.charAt(at)}`, end: at + 1 }
  }
  const code = Number.parseInt(digits, HEX_RADIX)
  const end = at + 1 + digits.length
  if (code === 0) {
    return { text: undefined, end }
  }
  if (code > MAX_CODE_POINT) {
    return { text: UNKNOWN, end }
  }
  return { text: String.fromCodePoint(code), end }
}

/**
 * Decodes the `\c` at `at`: the control character of the low five bits of the first byte after it, which is a
 * NUL for a space, `@`, a backquote and the characters U+0800 to U+0FFF. A character past ASCII leaves its other
 * bytes behind, which are no text, so it reads as unknown. The legacy reading reads `\c?` by that rule, where the
 * other reads the delete character; it takes one backslash after the `\c` where the other takes two; and of a
 * `\c` that ends the body it keeps the backslash alone.
 */
function controlEscape(body: string, at: number, legacy: boolean): AnsiEscape {
  const code = body.codePointAt(at + 1)
  if (code === undefined) {
    let kept = "\\c"
    if (legacy) {
      kept = "\\"
    }
    return { text: kept, end: at + 1 }
  }
  const character = String.fromCodePoint(code)
  let end = at + 1 + character.length
  if (!legacy && character === "?") {
    return { text: DELETE, end }
  }
  if (!legacy && character === "\\" && body.charAt(end) === "\\") {
    end += 1
  }
  const [lead = 0] = UTF8.encode(character)
  const control = lead % CONTROL_VALUES
  if (control === 0) {
    return { text: undefined, end }
  }
  if (lead >= FIRST_NON_ASCII_BYTE) {
    return { text: UNKNOWN, end }
  }
  return { text: String.fromCodePoint(control), end }
}

/** Decodes the escape of `body` whose letter sits at `at`, as the `legacy` reading or the other reads it. */
function decodeAnsiEscape(body: string, at: number, legacy: boolean): AnsiEscape {
  const letter = body.charAt(at)
  const fixed = ANSI_C_ESCAPES.get(letter)
  if (fixed !== undefined) {
    return { text: fixed, end: at + 1 }
  }
  if (letter === "c") {
    return controlEscape(body, at, legacy)
  }
  if (letter === "x") {
    return byteEscape(body, at)
  }
  const codePointDigits = ANSI_C_CODE_POINT_DIGITS.get(letter)
  if (codePointDigits !== undefined) {
    return codePointEscape(body, at, codePointDigits, legacy)
  }
  // An octal escape's first digit is its letter.
  const octal = OCTAL_DIGITS.exec(body.slice(at, at + ANSI_C_OCTAL_DIGITS))?.[0]
  if (octal !== undefined) {
    return { text: byteText(Number.parseInt(octal, OCTAL_RADIX)), end: at + octal.length }
  }
  return { text: `\\${letter}`, end: at + 1 }
}

/** Where the quote that closes an ANSI-C body starting at `start` sits, a backslash escaping the character after it. */
function ansiBodyEnd(source: string, start: number): number {
  let i = start
  while (i < source.length && source.charAt(i) !== "'") {
    if (source.charAt(i) === "\\") {
      i += 1
    }
    i += 1
  }
  return Math.min(i, source.length)
}

/**
 * The text bash keeps of an ANSI-C quoted `$'...'` body starting at `start`, and the position after its closing
 * quote. An escape read as a NUL ends the text, whatever the rest of the body holds.
 */
function ansiQuotedBody(
  source: string,
  start: number,
  legacy: boolean,
): { readonly text: string; readonly end: number } {
  const close = ansiBodyEnd(source, start)
  const body = source.slice(start, close)
  let text = ""
  let i = 0
  while (i < body.length) {
    if (body.charAt(i) === "\\" && i + 1 < body.length) {
      const decoded = decodeAnsiEscape(body, i + 1, legacy)
      if (decoded.text === undefined) {
        return { text, end: close + 1 }
      }
      text += decoded.text
      i = decoded.end
    } else {
      text += body.charAt(i)
      i += 1
    }
  }
  return { text, end: close + 1 }
}

export { ansiQuotedBody, UNKNOWN }

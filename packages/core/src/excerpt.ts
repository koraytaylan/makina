/**
 * Bounded quoting of model-authored text in host reports, errors and tool
 * results: an over-limit text keeps both its opening and its end, where a
 * role's BLOCKED/COMPLETE status line usually is, around an explicit marker.
 */

/** An over-limit excerpt keeps two equal parts: the head and the tail. */
const EXCERPT_PARTS = 2
const HIGH_SURROGATE_FIRST = 0xd8_00
const HIGH_SURROGATE_LAST = 0xdb_ff
const LOW_SURROGATE_FIRST = 0xdc_00
const LOW_SURROGATE_LAST = 0xdf_ff

function isHighSurrogate(code: number): boolean {
  return code >= HIGH_SURROGATE_FIRST && code <= HIGH_SURROGATE_LAST
}

function isLowSurrogate(code: number): boolean {
  return code >= LOW_SURROGATE_FIRST && code <= LOW_SURROGATE_LAST
}

/** Whether a cut before UTF-16 index `index` of `text` would split a surrogate pair. */
function splitsSurrogatePair(text: string, index: number): boolean {
  return (
    index > 0 &&
    index < text.length &&
    isHighSurrogate(text.charCodeAt(index - 1)) &&
    isLowSurrogate(text.charCodeAt(index))
  )
}

/** Control and line or paragraph separator characters, which would break untrusted text across host lines. */
const UNPRINTABLE_CHARACTERS = /[\p{Cc}\p{Zl}\p{Zp}]/gu

/**
 * `text` with every control, line-separator and paragraph-separator character replaced by a space, so
 * text echoed from untrusted input stays on one printable line in a toast or transcript. The length is
 * unchanged, so an excerpt taken before or after keeps its bound.
 */
export function printableText(text: string): string {
  return text.replace(UNPRINTABLE_CHARACTERS, " ")
}

/**
 * `text` with each of its lines made printable by printableText, keeping the line breaks between
 * them, for a multi-line reply the person reads line by line. The length is unchanged, as
 * printableText's is.
 */
export function printableLines(text: string): string {
  return text.split("\n").map(printableText).join("\n")
}

/**
 * The first `end` UTF-16 code units of `text`, one fewer when the cut would
 * split a surrogate pair, so the prefix ends on a code point boundary and never
 * leaves the pair's high half alone.
 */
export function codePointPrefix(text: string, end: number): string {
  if (splitsSurrogatePair(text, end)) {
    return text.slice(0, end - 1)
  }
  return text.slice(0, end)
}

/** Bound on one role reply or report quoted in a host summary or tool result. */
export const MAX_ROLE_SUMMARY_CHARACTERS = 4000

/** The marker an over-limit excerpt places where its omitted middle was, naming how many code units it dropped. */
export function omissionMarker(omitted: number): string {
  return `...[${omitted} characters omitted]...`
}

/**
 * Quote `text` within `limit` UTF-16 code units: text that fits is returned
 * unchanged; longer text keeps an equal head and tail around a
 * `...[N characters omitted]...` marker counting exactly the removed code
 * units, so the whole excerpt, marker included, stays within `limit` whenever
 * `limit` can hold the marker at all. A cut never splits a surrogate pair: the
 * pair is omitted whole, so either part may be one code unit shorter.
 */
export function excerpt(text: string, limit: number): string {
  if (text.length <= limit) {
    return text
  }
  // The marker for the whole text's length is at least as long as the real one.
  const kept = Math.max(0, Math.floor((limit - omissionMarker(text.length).length) / EXCERPT_PARTS))
  const head = codePointPrefix(text, kept)
  const tailStart = text.length - kept
  let tailFrom = tailStart
  if (splitsSurrogatePair(text, tailStart)) {
    tailFrom = tailStart + 1
  }
  const omitted = tailFrom - head.length
  return `${head}${omissionMarker(omitted)}${text.slice(tailFrom)}`
}

/** The mark that ends a text cut at its end. */
export const END_CUT_MARK = "…"

/** Keep the newest part of a streaming line without splitting a Unicode character. */
export function excerptEnd(text: string, limit: number): string {
  if (text.length <= limit) {
    return text
  }
  if (limit < END_CUT_MARK.length) {
    return ""
  }
  let start = text.length - limit + END_CUT_MARK.length
  if (splitsSurrogatePair(text, start)) {
    start += 1
  }
  return END_CUT_MARK + text.slice(start)
}

/**
 * `text` made printable by printableText and bounded to `limit` code units by keeping its start, for
 * a line read from its start: a longer text is cut on a code point boundary, trimmed of its trailing
 * blanks and ended with END_CUT_MARK. A limit with no room for the mark yields the empty string.
 */
export function printableStart(text: string, limit: number): string {
  const printable = printableText(text)
  if (printable.length <= limit) {
    return printable
  }
  if (limit < END_CUT_MARK.length) {
    return ""
  }
  const kept = codePointPrefix(printable, limit - END_CUT_MARK.length)
  return `${kept.trimEnd()}${END_CUT_MARK}`
}

/**
 * `text` made printable by printableText and then bounded by excerpt to `limit` code units, the
 * composition every host line of untrusted text uses so the line stays one printable, bounded line.
 */
export function printableExcerpt(text: string, limit: number): string {
  return excerpt(printableText(text), limit)
}

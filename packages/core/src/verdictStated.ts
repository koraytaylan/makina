/** A verdict a reply states, as a key and a value, beside the one its reader would take. */
import { jsonSpans, parseJsonSpan, someNestedRecord } from "./jsonSpans.ts"

/** The word a verdict is named by, in any case, before a value whose case counts. */
const VERDICT_WORD = [..."verdict"].map((letter) => `[${letter.toUpperCase()}${letter}]`).join("")

/** That word as a key or a label, in any quoting or emphasis, with the colon or equals sign that gives it a value. */
const VERDICT_KEY = String.raw`(?<![\p{L}\p{N}_])${VERDICT_WORD}["'\x60*_]*\s*[:=]`

/**
 * The words that refuse under a verdict label, on contract and off it, in any case. A word that
 * accepts ("pass") or describes ("blocking", "rejects") is none, so it never makes a reply ambiguous.
 */
const REFUSING_WORDS: readonly string[] = [
  "reject",
  "rejected",
  "rejection",
  "decline",
  "declined",
  "deny",
  "denied",
  "disapprove",
  "disapproved",
  "refuse",
  "refused",
  "fail",
  "failed",
  "block",
  "blocked",
  "changes requested",
  "request changes",
  "not accepted",
  "not approved",
  "not viable",
]

/**
 * Where a verdict label stands outside a block: as a quoted key, as the first key of a block cut off
 * before it closed, or opening a line, a sentence or a clause, past its list and emphasis markers and
 * a determiner ("My final verdict"). The word further into a clause describes something else.
 */
const LABEL_POSITION = String.raw`(?:["'{]\s*|(?:^|[.!?:;]\s)[^\p{L}\p{N}\n]*(?:\d+[.)]\s+)?(?:(?:my|our|the|final|overall)\s+){0,2})`

/** A verdict label whose value, past quoting, emphasis and an opening bracket, is a refusing word. */
const LABELED_REFUSAL = new RegExp(
  String.raw`${LABEL_POSITION}verdict["'\x60*_]*\s*[:=]["'\x60*_\s([]*(?:${REFUSING_WORDS.join("|").replaceAll(" ", String.raw`\s+`)})(?![\p{L}\p{N}-]|_[\p{L}\p{N}])`,
  "imu",
)

/** Whether one object names, under a `verdict` key of any case, anything but exactly `decision`. */
function namesAnotherVerdict(decision: string): (record: Record<string, unknown>) => boolean {
  return (record) =>
    Object.entries(record).some(
      ([key, value]) => key.trim().toLowerCase() === "verdict" && value !== decision,
    )
}

/**
 * Whether `text` states, as a key and a value, a verdict other than `decision`. In braces any value
 * that is not exactly `decision` is one: under a key of any case in a block that parses, at any
 * depth, and after a key in any quoting in a block that does not. Around the blocks, cut-off ones
 * included, only a verdict label whose value is a refusing word is one. A mention that gives no
 * value states none ("My verdict follows."), and neither does a label whose value is no decision
 * ("Verdict: see the JSON below.") or is `decision` itself, nor the word inside a sentence or
 * inside a string of a block that parses.
 */
function statesAnotherVerdict(text: string, decision: string): boolean {
  const inBraces = new RegExp(
    String.raw`${VERDICT_KEY}(?!\s*["'\x60]?${decision}["'\x60]?(?![\p{L}\p{N}_-]))`,
    "u",
  )
  const direct = namesAnotherVerdict(decision)
  const spans = jsonSpans(text)
  const around = spans.reduceRight(
    (rest, [start, end]) => `${rest.slice(0, start)}{}${rest.slice(end)}`,
    text,
  )
  return (
    LABELED_REFUSAL.test(around) ||
    spans.some((span) => {
      const raw = parseJsonSpan(text, span)
      if (raw !== undefined) {
        return someNestedRecord(raw, direct)
      }
      return inBraces.test(text.slice(span[0], span[1]))
    })
  )
}

export { namesAnotherVerdict, statesAnotherVerdict, VERDICT_WORD }

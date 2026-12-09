import { expect, test } from "bun:test"
import {
  type ConsultVerdict,
  correctionDiscardsBlocked,
  parseConsultVerdict,
} from "../src/consultVerdict.ts"
import { MAX_ROLE_SUMMARY_CHARACTERS } from "../src/excerpt.ts"

const fenced = (value: unknown) => `\`\`\`json\n${JSON.stringify(value)}\n\`\`\``

test("a viable verdict carries its direction", () => {
  expect(
    parseConsultVerdict(fenced({ verdict: "VIABLE", direction: "  Reuse the helper.  " })),
  ).toEqual({ verdict: "VIABLE", direction: "Reuse the helper." })
})

test("a blocked verdict carries its reason", () => {
  expect(
    parseConsultVerdict(fenced({ verdict: "BLOCKED", reason: "The touches omit the file." })),
  ).toEqual({ verdict: "BLOCKED", reason: "The touches omit the file." })
})

test.each([
  ["prose", "Try again."],
  ["an unknown verdict", fenced({ verdict: "MAYBE", direction: "x" })],
  ["a viable verdict with no direction", fenced({ verdict: "VIABLE" })],
  ["a viable verdict carrying a reason", fenced({ verdict: "VIABLE", reason: "x" })],
  ["a blank direction", fenced({ verdict: "VIABLE", direction: "   " })],
  ["a non-string reason", fenced({ verdict: "BLOCKED", reason: 3 })],
  [
    "a verdict with an extra key",
    fenced({ verdict: "VIABLE", direction: "x", status: "COMPLETE" }),
  ],
  [
    "two competing verdicts",
    `${fenced({ verdict: "VIABLE", direction: "x" })}\n${fenced({ verdict: "BLOCKED", reason: "y" })}`,
  ],
])("%s is no verdict", (_, reply) => {
  expect(parseConsultVerdict(reply)).toBeNull()
})

test("a direction past the role summary bound is cut, never refused", () => {
  const verdict = parseConsultVerdict(
    fenced({ verdict: "VIABLE", direction: "x".repeat(MAX_ROLE_SUMMARY_CHARACTERS * 2) }),
  )
  expect(verdict?.verdict).toBe("VIABLE")
  expect((verdict as { direction: string }).direction.length).toBeLessThanOrEqual(
    MAX_ROLE_SUMMARY_CHARACTERS,
  )
})

const VIABLE_CORRECTION = fenced({ verdict: "VIABLE", direction: "Reuse the helper." })

/** The contract's format with a direction, which alone reads as a viable verdict. */
const VIABLE_EXAMPLE = 'Format: {"verdict":"VIABLE","direction":"reuse the helper"}'

test.each([
  ["single quotes", "{'verdict':'BLOCKED','reason':'no'}"],
  ["a markdown verdict line", "**Verdict:** BLOCKED"],
  ["a plain label", "verdict: BLOCKED"],
  ["an equals sign", "Verdict = blocked"],
  ["a block cut off before it closed", "Mine: {'verdict': 'BLOCKED'"],
])(
  "a VIABLE example beside %s, in either order, is no verdict, and no correction makes it one",
  (_, blocked) => {
    for (const reply of [`${VIABLE_EXAMPLE}\n${blocked}`, `${blocked}\n${VIABLE_EXAMPLE}`]) {
      expect(parseConsultVerdict(reply)).toBeNull()
      expect(correctionDiscardsBlocked(reply, VIABLE_CORRECTION)).toBe(true)
    }
  },
)

test.each([
  ["a sentence that announces it", "My verdict follows."],
  ["a label that points at the block", "Verdict: see the JSON below."],
  ["a mention of the field", "I filled in the verdict field as the contract asks."],
  ["a markdown label whose value is VIABLE", "**Verdict:** VIABLE"],
  ["a sentence about what blocks the build", "The lock file blocks nothing here."],
  ["a verdict named inside a sentence", "It reads the reply's verdict: blocked ones stop."],
])("a VIABLE with %s before or after its block is read as VIABLE", (_, prose) => {
  const viable: ConsultVerdict = { verdict: "VIABLE", direction: "Reuse the helper." }
  expect(parseConsultVerdict(`${prose}\n\n${fenced(viable)}`)).toEqual(viable)
  expect(parseConsultVerdict(`${JSON.stringify(viable)}\n\n${prose}`)).toEqual(viable)
})

test.each([
  ["a blocked verdict with a key too many", fenced({ verdict: "BLOCKED", reason: "x", note: "y" })],
  ["a blocked verdict with no reason", fenced({ verdict: "BLOCKED" })],
  ["a blocked verdict wrapped in another object", fenced({ answer: { verdict: "BLOCKED" } })],
  ["a blocked verdict in a block that does not parse", '{"verdict": "BLOCKED", "reason": oops}'],
  [
    "a blocked verdict cut off before it closed",
    'My answer: {"verdict": "BLOCKED", "reason": "the',
  ],
  ["a blocked answer as a markdown line", "**Verdict:** BLOCKED\n\nThe touches omit the file."],
  ["a blocked answer in prose", "There is no developer path: the touches omit the file."],
  ["a blocked answer in lower case", fenced({ verdict: "blocked", reason: "x" })],
  ["a blocked answer in single quotes", "{'verdict': 'BLOCKED', 'reason': 'x'}"],
  ["a blocked answer with unquoted keys", '{verdict: "BLOCKED", reason: "x"}'],
  ["a blocked answer in YAML", "verdict: BLOCKED\nreason: the touches omit the file"],
  ["a blocked answer in another vocabulary", fenced({ verdict: "NO_PATH", reason: "x" })],
  ["a reply that held no answer", "I would try the helper."],
  [
    "a viable answer beside a blocked one",
    `${fenced({ verdict: "VIABLE" })}\n${fenced({ answer: { verdict: "BLOCKED" } })}`,
  ],
  [
    "a viable answer withdrawn for a blocked one",
    'I tried. {"verdict":"VIABLE","direction":"x"} is not possible. Answer: {"verdict": BLOCKED, "reason":"no"}',
  ],
])("a correction that finds a viable path after %s is no verdict", (_, original) => {
  expect(parseConsultVerdict(original)).toBeNull()
  expect(correctionDiscardsBlocked(original, VIABLE_CORRECTION)).toBe(true)
})

/** The contract's format an architect may copy beside its own answer. */
const FORMAT = 'Format: {"verdict":"VIABLE","direction":"..."}'

test.each([
  ["a lower-case verdict", '{"verdict":"blocked","reason":"no path"}'],
  ["an unquoted value", '{"verdict": BLOCKED, "reason":"no"}'],
  ["single quotes", "{'verdict':'BLOCKED','reason':'no'}"],
  ["unquoted keys", '{verdict: "BLOCKED", reason: "no"}'],
  ["a capitalised key", '{"Verdict":"BLOCKED","reason":"no"}'],
  ["a markdown verdict line", "**Verdict:** BLOCKED"],
  ["a verdict in a sentence", "My verdict is BLOCKED."],
  ["a verdict in a table", "| verdict | BLOCKED |"],
  ["a verdict in braces", "Verdict: {BLOCKED}"],
  ["YAML", "verdict: BLOCKED\nreason: the touches omit the file"],
  ["another vocabulary", fenced({ verdict: "NO_PATH", reason: "no" })],
  ["a verdict cut off before its value", '{"verdict":'],
])("a viable correction after a VIABLE beside %s, in either order, is no verdict", (_, blocked) => {
  expect(correctionDiscardsBlocked(`${FORMAT}\nMine: ${blocked}`, VIABLE_CORRECTION)).toBe(true)
  expect(correctionDiscardsBlocked(`Mine: ${blocked}\n${FORMAT}`, VIABLE_CORRECTION)).toBe(true)
})

test.each([
  ["has no direction", fenced({ verdict: "VIABLE" })],
  ["follows a label", `My verdict: ${JSON.stringify({ verdict: "VIABLE" })}`],
  ["follows a label and a code fence", `Here is my verdict:\n${fenced({ verdict: "VIABLE" })}`],
  [
    "sat in a block that does not parse",
    fenced({ verdict: "VIABLE", direction: "x" }).replace("}", ",}"),
  ],
])("a correction that restates a first reply whose VIABLE %s stands", (_, original) => {
  expect(parseConsultVerdict(original)).toBeNull()
  expect(correctionDiscardsBlocked(original, VIABLE_CORRECTION)).toBe(false)
})

test("a correction that says BLOCKED stands after any first reply", () => {
  const blocked = fenced({ verdict: "BLOCKED", reason: "The touches omit the file." })
  expect(correctionDiscardsBlocked(fenced({ verdict: "BLOCKED" }), blocked)).toBe(false)
  expect(correctionDiscardsBlocked("I would try the helper.", blocked)).toBe(false)
  expect(correctionDiscardsBlocked(fenced({ verdict: "VIABLE" }), blocked)).toBe(false)
})

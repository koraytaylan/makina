import { describe, expect, test } from "bun:test"
import { REVIEW_ID_KEY } from "../src/externalKeys.ts"
import { findingLines, parseVerdict, parseVerdictRecord } from "../src/verdict.ts"
import { correctionDiscardsRejection } from "../src/verdictCorrection.ts"

const fencedVerdict = (payload: unknown): string => `\`\`\`json\n${JSON.stringify(payload)}\n\`\`\``

/** The lines the locator tests cite. */
const FIRST_LINE = 12
const LAST_LINE = 20

test("a finding's lines are the first and last its locator names", () => {
  const lines = (file?: string) =>
    findingLines({ title: "issue", ...(file !== undefined && { file }) })
  expect(lines(`src/a.ts:${FIRST_LINE}`)).toEqual([FIRST_LINE, FIRST_LINE])
  expect(lines(`src/a.ts:${FIRST_LINE}-${LAST_LINE}`)).toEqual([FIRST_LINE, LAST_LINE])
  expect(lines(` src/a.ts:${FIRST_LINE}:4 `)).toEqual([FIRST_LINE, FIRST_LINE])
  expect(lines("src/a.ts")).toBeUndefined()
  expect(lines()).toBeUndefined()
})

const ACCEPT = fencedVerdict({ verdict: "ACCEPT", findings: [] })
const FINDING = { title: "wrong", severity: "major", file: "src/a.ts:12" }
const discards = (original: string) => correctionDiscardsRejection(original, ACCEPT)

/** The contract's example a reviewer may copy beside its own decision. */
const EXAMPLE = 'Example: {"verdict":"ACCEPT"}'

/** An ACCEPT in a block that does not parse. */
const UNPARSED_ACCEPT = '{"verdict": "ACCEPT", "findings": [],}'

describe("a format correction that discards a rejection", () => {
  test("an ACCEPT after a reply that signals a rejection discards it", () => {
    expect(discards(fencedVerdict({ verdict: "REJECT", findings: [FINDING] }))).toBe(true)
    expect(discards(fencedVerdict({ verdict: "REJECT", findings: [] }))).toBe(true)
    expect(discards(fencedVerdict({ verdict: "ACCEPT", findings: [FINDING] }))).toBe(true)
    expect(discards(JSON.stringify({ verdict: "ACCEPT", findings: { a: FINDING } }))).toBe(true)
    expect(discards(fencedVerdict({ review: { verdict: "REJECT" } }))).toBe(true)
    // A block that does not parse, and one cut off before it closed.
    expect(discards('{"verdict": "REJECT", "findings": [{"title": "wrong",}]}')).toBe(true)
    expect(discards('My verdict: {"verdict": "REJECT", "findings": [')).toBe(true)
    // An ACCEPT beside a rejection, in the same reply.
    expect(discards(`${ACCEPT}\n${fencedVerdict({ review: { verdict: "REJECT" } })}`)).toBe(true)
  })

  test.each([
    ["a markdown verdict line", "**Verdict: REJECT**\n\n1. `add()` returns the wrong sign."],
    ["prose", "I reject this change: the negative branch is never tested."],
    ["a lower-case verdict", fencedVerdict({ verdict: "reject", findings: [] })],
    ["a verdict spelled REJECTED", fencedVerdict({ verdict: "REJECTED", findings: [] })],
    ["single quotes", "{'verdict': 'REJECT', 'findings': []}"],
    ["unquoted keys", '{verdict: "REJECT", findings: []}'],
    ["YAML", "verdict: REJECT\nfindings:\n  - title: wrong sign"],
    ["another vocabulary", fencedVerdict({ verdict: "FAIL", issues: [{ title: "wrong sign" }] })],
    ["no decision", "I could not decide."],
    ["a payload with no verdict", fencedVerdict({ ok: true, findings: [] })],
  ])(
    "an ACCEPT after a reply that did not itself say ACCEPT (%s) restates nothing",
    (_, original) => {
      expect(discards(original)).toBe(true)
    },
  )

  test("a correction that still rejects, or is no verdict, discards nothing", () => {
    const rejected = fencedVerdict({ verdict: "REJECT", findings: [FINDING] })
    expect(correctionDiscardsRejection(rejected, rejected)).toBe(false)
    expect(correctionDiscardsRejection(rejected, "still no verdict")).toBe(false)
  })
})

describe("a format correction after a reply that said ACCEPT", () => {
  test.each([
    ["a lower-case verdict", '{"verdict":"reject","findings":[]}'],
    ["a verdict spelled REJECTED", '{"verdict":"REJECTED"}'],
    ["an unquoted value", '{"verdict": REJECT, "findings": [ {"title":"x"} ]}'],
    ["single quotes", "{'verdict':'REJECT'}"],
    ["unquoted keys", '{verdict: "REJECT", findings: []}'],
    ["a capitalised key", '{"Verdict":"REJECT"}'],
    ["a markdown verdict line", "**Verdict:** REJECT"],
    ["a verdict in a sentence", "My verdict is REJECT."],
    ["a verdict in a table", "| verdict | REJECT |"],
    ["a verdict in a code fence", "Verdict:\n```\nREJECT\n```"],
    ["a verdict in braces", "Verdict: {REJECT}"],
    ["a verdict given as an object that does not parse", '{"verdict": {"value": "REJECT",}}'],
    ["YAML", "verdict: REJECT\nfindings:\n  - title: wrong sign"],
    ["another vocabulary", fencedVerdict({ verdict: "FAIL", issues: [{ title: "wrong sign" }] })],
    ["a block cut off before it closed", '{"verdict":"REJECT"'],
    ["a verdict cut off before its value", '{"verdict":'],
    ["findings given as an object", fencedVerdict({ verdict: "ACCEPT", findings: { a: FINDING } })],
    ["findings given as a markdown list", "Findings:\n- `add()` returns the wrong sign"],
    ["findings under a heading", "## Findings\n\n- [ ] `add()` returns the wrong sign"],
    ["a findings list cut off before it closed", '{"verdict": "ACCEPT", "findings": ['],
  ])("an ACCEPT beside %s, in either order, restates nothing", (_, contrary) => {
    expect(discards(`${EXAMPLE}\nMy decision: ${contrary}`)).toBe(true)
    expect(discards(`My decision: ${contrary}\n${EXAMPLE}`)).toBe(true)
  })

  test.each([
    ["with no findings", fencedVerdict({ verdict: "ACCEPT" })],
    ["wrapped in another object", fencedVerdict({ review: { verdict: "ACCEPT" } })],
    ["in a block that does not parse", UNPARSED_ACCEPT],
    ["in a block cut off before it closed", '{"verdict": "ACCEPT", "findings": []'],
    ["after a label", `My verdict: ${UNPARSED_ACCEPT}`],
    ["after a label and a code fence", `Here is my verdict:\n${ACCEPT}`],
    ["after the same verdict as text", `**Verdict:** ACCEPT\n\n${UNPARSED_ACCEPT}`],
    ["twice", `${EXAMPLE}\n${ACCEPT}`],
  ])("an ACCEPT after a reply that said only ACCEPT, %s, discards nothing", (_, original) => {
    expect(discards(original)).toBe(false)
  })
})

/** The contract's example as a scoped review reads it: it names the scope. */
const SCOPED_EXAMPLE = `Example: ${JSON.stringify({ [REVIEW_ID_KEY]: "S1", verdict: "ACCEPT", findings: [] })}`

describe("a reply that states another verdict beside an ACCEPT, read on its first turn", () => {
  test.each([
    ["single quotes", "{'verdict':'REJECT'}"],
    ["unquoted keys", '{verdict: "REJECT"}'],
    ["a markdown verdict line", "**Verdict:** REJECT"],
    ["a markdown label closed before its colon", "**Verdict**: `REJECT`"],
    ["a quoted label with an emphasised value", "> **Verdict**: _Rejected_"],
    ["a plain label", "verdict: REJECT"],
    ["an equals sign", "Verdict = rejected"],
    ["a label in another vocabulary", "My final verdict: changes requested"],
    ["a label in a numbered list", "1. Verdict: REJECT"],
    ["a label after a sentence", "I read the change. Verdict: REJECT"],
    ["a label after another label", "Mine: **Verdict:** REJECT"],
    ["a YAML key", "review:\n  verdict: REJECT"],
    ["an unquoted key in a block cut off before it closed", 'Mine: {verdict: "REJECT"'],
    ["a lower-case verdict", '{"verdict":"reject"}'],
    ["a verdict spelled REJECTED", '{"verdict":"REJECTED"}'],
    ["an unquoted value", '{"verdict": REJECT}'],
    ["a capitalised key", '{"Verdict":"REJECT"}'],
    ["another vocabulary in braces", "{'verdict': 'FAIL'}"],
    ["a block cut off before it closed", "Mine: {'verdict': 'REJECT'"],
  ])(
    "an ACCEPT example beside %s, in either order, is no verdict, and no correction makes it one",
    (_, contrary) => {
      for (const example of [EXAMPLE, SCOPED_EXAMPLE]) {
        for (const reply of [`${example}\n${contrary}`, `${contrary}\n${example}`]) {
          expect(parseVerdictRecord(reply)).toBeNull()
          expect(discards(reply)).toBe(true)
        }
      }
    },
  )
})

describe("an accepting reply with prose around its block, read on its first turn", () => {
  test.each([
    ["a sentence that announces it", "My verdict follows."],
    ["a label that points at the block", "Verdict: see the JSON below."],
    ["a mention of the field", "I filled in the verdict field as the contract asks."],
    ["findings named in prose", "No findings."],
    ["a markdown label whose value is ACCEPT", "**Verdict:** ACCEPT"],
    ["a plain label whose value is ACCEPT", "verdict = ACCEPT"],
    ["a label that says what was not found", "Verdict: no blocking issues."],
    ["a sentence about what the change rejects", "The parser rejects unknown keys, as planned."],
    ["a rejecting word under another label", "Outcome: rejected inputs are logged."],
    [
      "a verdict named inside a sentence",
      "It reads the reply's verdict: rejected ones are retried.",
    ],
    ["code that names a verdict inside a sentence", "It makes `verdict: REJECT` impossible there."],
    ["a sentence", "I read every changed line and ran the task's checks."],
  ])("an ACCEPT with %s before or after its block is read as ACCEPT", (_, prose) => {
    expect(parseVerdict(`${prose}\n\n${ACCEPT}`)).toEqual({ verdict: "ACCEPT", findings: [] })
    expect(parseVerdict(`${ACCEPT}\n\n${prose}`)).toEqual({ verdict: "ACCEPT", findings: [] })
  })

  test("an ACCEPT whose own block quotes a refusing label in a string is read as ACCEPT", () => {
    const quoting = {
      verdict: "ACCEPT",
      findings: [],
      note: "The fixture's line 'Verdict: REJECT'.",
    }
    expect(parseVerdict(JSON.stringify(quoting))?.verdict).toBe("ACCEPT")
    expect(
      parseVerdict(`${JSON.stringify({ output: "verdict: rejected" })}\n${ACCEPT}`)?.verdict,
    ).toBe("ACCEPT")
  })

  test("an ACCEPT after the contract's own choice of verdicts is read as ACCEPT", () => {
    const format = 'The format is {"verdict": "ACCEPT" | "REJECT", "findings": [...]}.'
    expect(parseVerdict(`${format}\n\n${ACCEPT}`)?.verdict).toBe("ACCEPT")
    expect(parseVerdict(`Format: {'verdict': 'ACCEPT'}\n\n${ACCEPT}`)?.verdict).toBe("ACCEPT")
  })
})

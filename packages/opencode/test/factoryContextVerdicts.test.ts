import { expect, test } from "bun:test"
import { REVIEW_ID_KEY } from "@makina/core/externalKeys.ts"
import { promptVerdictWithFormatRetry } from "@makina/core/factoryRoleSessions.ts"
import { SessionNoReplyError } from "@makina/core/sessionNoReplyError.ts"
import type { Finding } from "@makina/core/types.ts"
import { parseVerdictRecord } from "@makina/core/verdict.ts"
import { parseWord, scriptedReplies } from "./factoryContextSupport.ts"

test.each([
  { replies: ["VERDICT first"], prompts: ["packet"], verdict: "first" },
  { replies: ["malformed", "VERDICT retried"], prompts: ["packet", "retry"], verdict: "retried" },
  { replies: ["malformed", "still malformed"], prompts: ["packet", "retry"], verdict: null },
])(
  "a verdict turn retries the format once and announces only a parsed verdict ($verdict)",
  async ({ replies, prompts, verdict }) => {
    const sent: string[] = []
    const announced: string[] = []
    const result = await promptVerdictWithFormatRetry(
      scriptedReplies([...replies], sent),
      "reviewer",
      {
        packet: "packet",
        retryPacket: "retry",
        options: { retries: 0, backoffMs: 0 },
        parse: parseWord,
        announce: (word) => {
          announced.push(word)
          return Promise.resolve(word.toUpperCase())
        },
      },
    )
    expect(sent).toEqual([...prompts])
    expect(result).toBe(verdict?.toUpperCase() ?? null)
    expect(announced).toEqual([verdict].filter((value) => value !== null))
  },
)

test("a verdict turn propagates a missing reply instead of retrying the format", async () => {
  const sent: string[] = []
  const failure = promptVerdictWithFormatRetry(scriptedReplies([], sent), "reviewer", {
    packet: "packet",
    retryPacket: "retry",
    options: { retries: 0, backoffMs: 0 },
    parse: parseWord,
    announce: (word) => Promise.resolve(word),
  })
  await expect(failure).rejects.toBeInstanceOf(SessionNoReplyError)
  expect(sent).toEqual(["packet"])
})

/** A review reply as a reviewer writes it: one JSON block. */
function reviewReply(reply: Record<string, unknown>): string {
  return `\`\`\`json\n${JSON.stringify(reply)}\n\`\`\``
}

const FINDING: Finding = { title: "missing bounds check", severity: "major", file: "src/a.ts:10" }

/** The contract's example a reviewer may copy beside its own decision, and that decision in spellings no reader takes. */
const EXAMPLE = `Example: ${JSON.stringify({ verdict: "ACCEPT" })}`
const LOWER_CASE_REJECTION = `My decision: ${JSON.stringify({ verdict: "reject", findings: [] })}`
const REJECTED = `My decision: ${JSON.stringify({ verdict: "REJECTED" })}`
const ACCEPT_WITH_RECEIPT = reviewReply({ [REVIEW_ID_KEY]: "S1", verdict: "ACCEPT", findings: [] })

/** The verdict a scoped review turn takes from `replies`: a reply that does not name scope S1 is no verdict. */
function scopedVerdict(replies: string[], sent: string[] = []) {
  return promptVerdictWithFormatRetry(scriptedReplies([...replies], sent), "reviewer", {
    packet: "packet",
    retryPacket: "retry",
    options: { retries: 0, backoffMs: 0 },
    parse: (text) => {
      const record = parseVerdictRecord(text)
      if (record === null || record.raw[REVIEW_ID_KEY] !== "S1") {
        return null
      }
      return record.verdict
    },
    announce: (verdict) => Promise.resolve(verdict),
  })
}

test.each([
  [
    "a complete REJECT that lacks its receipt",
    reviewReply({ verdict: "REJECT", findings: [FINDING] }),
  ],
  ["a REJECT with no finding", reviewReply({ verdict: "REJECT", findings: [] })],
  ["an ACCEPT that reports a finding", reviewReply({ verdict: "ACCEPT", findings: [FINDING] })],
  [
    "a REJECT whose JSON is malformed",
    reviewReply({ verdict: "REJECT", findings: [FINDING] }).replace("}]", ",}]"),
  ],
  ["a REJECT cut off before its block closed", '{"verdict": "REJECT", "findings": ['],
  [
    "a rejection as a markdown verdict line",
    "**Verdict: REJECT**\n\n1. `add()` returns the wrong sign (src/mathmod.ts:4).",
  ],
  ["a rejection in prose", "I reject this change: the negative branch is never tested."],
  ["a rejection in lower case", reviewReply({ verdict: "reject", findings: [] })],
  ["a rejection spelled REJECTED", reviewReply({ verdict: "REJECTED", findings: [] })],
  ["a rejection in single quotes", "{'verdict': 'REJECT', 'findings': []}"],
  ["a rejection with unquoted keys", '{verdict: "REJECT", findings: []}'],
  ["a rejection in YAML", "verdict: REJECT\nfindings:\n  - title: wrong sign"],
  [
    "a rejection in another vocabulary",
    reviewReply({ verdict: "FAIL", issues: [{ title: "wrong sign" }] }),
  ],
  ["a reply that held no verdict", "I could not decide on this scope."],
  [
    "a reply that accepted in one block and rejected in another",
    `${reviewReply({ verdict: "ACCEPT", findings: [] })}\n${reviewReply({ review: { verdict: "REJECT" } })}`,
  ],
  ["an ACCEPT example before a lower-case rejection", `${EXAMPLE}\n${LOWER_CASE_REJECTION}`],
  ["a lower-case rejection before an ACCEPT example", `${LOWER_CASE_REJECTION}\n${EXAMPLE}`],
  ["an ACCEPT example before a rejection spelled REJECTED", `${EXAMPLE}\n${REJECTED}`],
  ["a rejection spelled REJECTED before an ACCEPT example", `${REJECTED}\n${EXAMPLE}`],
  [
    "an ACCEPT example before a rejection in single quotes",
    `${EXAMPLE}\nMine: {'verdict':'REJECT'}`,
  ],
  [
    "a rejection in single quotes before an ACCEPT example",
    `Mine: {'verdict':'REJECT'}\n${EXAMPLE}`,
  ],
  ["an ACCEPT example before a markdown verdict line", `${EXAMPLE}\n**Verdict:** REJECT`],
  ["a markdown verdict line before an ACCEPT example", `**Verdict:** REJECT\n${EXAMPLE}`],
  [
    "an ACCEPT whose findings are an object",
    reviewReply({ verdict: "ACCEPT", findings: { a: FINDING } }),
  ],
])("a format correction that accepts after %s is no verdict", async (_case, first) => {
  expect(await scopedVerdict([first, ACCEPT_WITH_RECEIPT])).toBeNull()
})

/** The contract's example as a scoped review reads it: it names the scope, so alone it is a verdict. */
const SCOPED_EXAMPLE = `Example: ${JSON.stringify({ [REVIEW_ID_KEY]: "S1", verdict: "ACCEPT", findings: [] })}`

test.each(
  ["Mine: {'verdict':'REJECT'}", 'Mine: {verdict: "REJECT"}', "**Verdict:** REJECT"].flatMap(
    (rejection) => [[`${SCOPED_EXAMPLE}\n${rejection}`], [`${rejection}\n${SCOPED_EXAMPLE}`]],
  ),
)(
  "a reply that states another verdict beside an ACCEPT example is asked for a correction, whose ACCEPT is no verdict: %j",
  async (first) => {
    const sent: string[] = []
    expect(await scopedVerdict([first, ACCEPT_WITH_RECEIPT], sent)).toBeNull()
    expect(sent).toEqual(["packet", "retry"])
  },
)

test.each([
  ["a sentence that announces it", "My verdict follows."],
  ["a label that points at the block", "Verdict: see the JSON below."],
  ["a mention of the field", "I filled in the verdict field as the contract asks."],
  ["findings named in prose", "No findings."],
  ["a label whose value is ACCEPT", "**Verdict:** ACCEPT"],
])(
  "an ACCEPT with %s before its fenced block is taken on the first turn, with no correction asked",
  async (_case, prose) => {
    const sent: string[] = []
    expect(await scopedVerdict([`${prose}\n\n${ACCEPT_WITH_RECEIPT}`], sent)).toEqual({
      verdict: "ACCEPT",
      findings: [],
    })
    expect(sent).toEqual(["packet"])
  },
)

test("a format correction that restates its rejection is taken", async () => {
  const first = reviewReply({ verdict: "REJECT", findings: [FINDING] })
  const corrected = reviewReply({ [REVIEW_ID_KEY]: "S1", verdict: "REJECT", findings: [FINDING] })
  expect(await scopedVerdict([first, corrected])).toEqual({
    verdict: "REJECT",
    findings: [FINDING],
  })
})

test.each([
  ["named no scope", reviewReply({ verdict: "ACCEPT", findings: [] })],
  [
    "sat in a block that does not parse",
    reviewReply({ verdict: "ACCEPT", findings: [] }).replace("}", ",}"),
  ],
])(
  "a format correction that accepts after a first reply whose ACCEPT %s is taken",
  async (_case, first) => {
    expect(await scopedVerdict([first, ACCEPT_WITH_RECEIPT])).toEqual({
      verdict: "ACCEPT",
      findings: [],
    })
  },
)

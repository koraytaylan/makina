import { expect, test } from "bun:test"
import { jsonSpans } from "../src/jsonSpans.ts"
import { jsonFences, structuredReply } from "../src/structuredReply.ts"
import { parseVerdict } from "../src/verdict.ts"

const cleanReview = JSON.stringify({ findings: [] })
const rejectedReview = JSON.stringify({ findings: [{ severity: "high", message: "Still broken" }] })
const fence = (payload: string): string => `\`\`\`json\n${payload}\n\`\`\``

test.each([
  (payload: string) =>
    `${fence(payload)}\nVerified theme.text.feedback.{error,warning,success,info}.base.`,
  (payload: string) => `The { braces } describe the API.\n${fence(payload)}`,
  (payload: string) => `The unmatched } is output.\n${fence(payload)}\nThe trailing { is prose.`,
  (payload: string) => `Checked { braces }.\n${payload}\nVerified feedback.{error,warning}.base.`,
])("fenced JSON is not confused with symbolic braces in surrounding prose", (wrap) => {
  for (const payload of [cleanReview, rejectedReview]) {
    expect(structuredReply(wrap(payload))).toEqual(JSON.parse(payload))
  }
})

test.each([
  (payload: string) => `${fence(payload)}\n${rejectedReview}`,
  (payload: string) => `${rejectedReview}\n${fence(payload)}`,
  (payload: string) => `${fence(payload)}\nFinal decision: {"findings":`,
  (payload: string) => `${fence(payload)}\nFinal decision: {findings:`,
  (payload: string) => `${fence(payload)}\n{}`,
  (payload: string) => `${fence(payload)}\n${fence("not JSON")}`,
  (payload: string) => `${fence(payload)}\n${fence(rejectedReview)}`,
])("competing or incomplete object payloads remain ambiguous", (wrap) => {
  expect(structuredReply(wrap(cleanReview))).toBeNull()
})

test.each(["[]", "null", "true", "not JSON"])(
  "invalid fenced object %s fails closed",
  (payload) => {
    expect(structuredReply(fence(payload))).toBeNull()
  },
)

const spanTexts = (text: string): string[] =>
  jsonSpans(text).map(([start, end]) => text.slice(start, end))

test.each<{ text: string; spans: string[] }>([
  { text: 'a {"q":"\\"}"} b', spans: ['{"q":"\\"}"}'] },
  { text: '{"s":"} { still string"}', spans: ['{"s":"} { still string"}'] },
  { text: 'Use the `{` token carefully.\n{"findings":[]}', spans: ['{"findings":[]}'] },
  { text: '{"a":1} then a trailing { never closes', spans: ['{"a":1}'] },
  { text: '{"a":{"b":2}} and {"c":3}', spans: ['{"a":{"b":2}}', '{"c":3}'] },
  { text: '{ "unterminated {"a":1} after', spans: ['{"a":1}'] },
  { text: '} stray close {"a":1}', spans: ['{"a":1}'] },
  { text: "no braces at all", spans: [] },
])("jsonSpans finds only balanced top-level objects in %j", ({ text, spans }) => {
  expect(spanTexts(text)).toEqual(spans)
})

test("jsonSpans resolves deep nesting without exhausting the call stack", () => {
  const depth = 50_000
  const text = `${"{".repeat(depth)}${"}".repeat(depth)} and ${"{".repeat(depth)}`
  expect(jsonSpans(text)).toEqual([[0, depth * 2]])
})

test("a stray prose brace no longer hides a complete payload", () => {
  const review = 'Use the `{` token carefully.\n{"findings":[]}'
  expect(structuredReply(review)).toEqual({ findings: [] })
  const verdict = 'Use the `{` token carefully.\n{"verdict":"ACCEPT","findings":[]}'
  expect(parseVerdict(verdict)?.verdict).toBe("ACCEPT")
})

test("a stray prose brace before competing payloads stays ambiguous", () => {
  const strayBrace = "Use `{` here."
  const rejected = JSON.stringify({ findings: [{ severity: "high" }] })
  expect(structuredReply([strayBrace, cleanReview, rejected].join("\n"))).toBeNull()
  expect(structuredReply([strayBrace, cleanReview, '{"status":'].join("\n"))).toBeNull()
})

test("jsonFences reports each whole fence and its exact content bounds", () => {
  const text = 'note\n```json  \r\n{"a":1}\n```\nmid\n```\n\n```\n'
  expect(
    jsonFences(text).map((match) => [
      text.slice(match.start, match.end),
      text.slice(match.contentStart, match.contentEnd),
    ]),
  ).toEqual([
    ['```json  \r\n{"a":1}\n```', '{"a":1}\n'],
    ["```\n\n```", "\n"],
  ])
  expect(jsonFences("no fences here")).toEqual([])
})

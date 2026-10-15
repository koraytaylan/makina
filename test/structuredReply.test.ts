import { expect, test } from "bun:test"
import { structuredReply } from "../src/structuredReply.ts"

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

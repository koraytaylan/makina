import { expect, test } from "bun:test"
import { promptVerdictWithFormatRetry } from "@makina/core/factoryRoleSessions.ts"
import { SessionNoReplyError } from "@makina/core/sessionNoReplyError.ts"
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

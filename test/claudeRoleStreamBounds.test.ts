import { expect, test } from "bun:test"
import type { RoleEvent } from "../src/claude/roleContract.ts"
import { MAX_ROLE_PROCESS_TEXT_CHARACTERS } from "../src/claude/roleSession.ts"
import { recordEvent } from "../src/claude/roleSessionRecords.ts"
import { parseRoleStreamLine } from "../src/claude/roleStream.ts"
import { omissionMarker } from "../src/excerpt.ts"
import { emptyTokens } from "../src/tokenUsage.ts"
import { partialSession } from "./claudeRoleHarness.ts"
import { wireLine } from "./fixtures/claudeStubRecords.ts"

const OVER_EXAMPLE_CHARACTERS = 70_000

function assistantLine(text: string): string {
  return wireLine({
    type: "assistant",
    message: {
      id: "msg_reply",
      model: "claude-haiku-5-5",
      stopReason: "end_turn",
      content: [{ type: "text", text }],
    },
  })
}

function assistantEvent(text: string): RoleEvent {
  return {
    kind: "assistant",
    messageId: "msg_reply",
    text,
    model: "m",
    stopReason: null,
    tokens: emptyTokens(),
  }
}

test("a long valid verdict parses to its full text, with no omission marker", () => {
  const text = `VERDICT head${"x".repeat(OVER_EXAMPLE_CHARACTERS)}tail`
  const parsed = parseRoleStreamLine(assistantLine(text))
  if (parsed.kind !== "event" || parsed.event.kind !== "assistant") {
    throw new Error("expected an assistant event")
  }
  expect(parsed.event.text).toBe(text)
  expect(parsed.event.text).not.toContain(omissionMarker(OVER_EXAMPLE_CHARACTERS))
})

test("a reply whose text fits the process's retained text bound is recorded whole", () => {
  const session = partialSession({ events: [] })
  const text = "y".repeat(MAX_ROLE_PROCESS_TEXT_CHARACTERS)
  expect(recordEvent(session, assistantEvent(text))).toBe(true)
  expect(session.events).toEqual([assistantEvent(text)])
  expect(session.retainedTextCharacters).toBe(MAX_ROLE_PROCESS_TEXT_CHARACTERS)
  expect(session.failure).toBeUndefined()
})

test("a reply that would pass the retained text bound is refused, names the bound, and records nothing", () => {
  const session = partialSession({ events: [] })
  const text = "z".repeat(MAX_ROLE_PROCESS_TEXT_CHARACTERS + 1)
  expect(recordEvent(session, assistantEvent(text))).toBe(false)
  expect(session.events).toEqual([])
  expect(session.retainedTextCharacters).toBe(0)
  expect(session.failure).toContain(
    `role reply exceeded the ${MAX_ROLE_PROCESS_TEXT_CHARACTERS} character bound on text retained per process`,
  )
  expect(session.failure).toStartWith("refused: ")
})

test("retained text accumulates across replies, so the reply that crosses the bound is the one refused", () => {
  const half = MAX_ROLE_PROCESS_TEXT_CHARACTERS / 2
  const session = partialSession({ events: [] })
  expect(recordEvent(session, assistantEvent("a".repeat(half)))).toBe(true)
  expect(recordEvent(session, assistantEvent("b".repeat(half)))).toBe(true)
  expect(recordEvent(session, assistantEvent("c"))).toBe(false)
  expect(session.events).toHaveLength(2)
  expect(session.retainedTextCharacters).toBe(MAX_ROLE_PROCESS_TEXT_CHARACTERS)
  expect(session.failure).toContain("exceeded the")
})

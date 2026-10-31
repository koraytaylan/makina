import { expect, test } from "bun:test"
import { MAX_ROLE_EVENT_TEXT_CHARACTERS } from "../src/claude/roleSession.ts"
import { parseRoleStreamLine } from "../src/claude/roleStream.ts"
import { wireLine } from "./fixtures/claudeStubRecords.ts"

/** The omission marker an over-cap text carries: the count of characters it dropped. */
const OMISSION_MARKER = /\.\.\.\[\d+ characters omitted\]\.\.\./

test("an assistant text over the per-event cap keeps its head and tail around an omission marker", () => {
  const overflow = 5000
  const text = `head${"x".repeat(MAX_ROLE_EVENT_TEXT_CHARACTERS + overflow)}tail`
  const parsed = parseRoleStreamLine(
    wireLine({
      type: "assistant",
      message: {
        id: "msg_long",
        model: "claude-haiku-5-5",
        stopReason: "end_turn",
        content: [{ type: "text", text }],
      },
    }),
  )
  if (parsed.kind !== "event" || parsed.event.kind !== "assistant") {
    throw new Error("expected an assistant event")
  }
  const retained = parsed.event.text
  expect(retained.length).toBeLessThanOrEqual(MAX_ROLE_EVENT_TEXT_CHARACTERS)
  expect(retained.startsWith("head")).toBe(true)
  expect(retained.endsWith("tail")).toBe(true)
  expect(OMISSION_MARKER.test(retained)).toBe(true)
})

test("an assistant text at the per-event cap is retained whole", () => {
  const text = "y".repeat(MAX_ROLE_EVENT_TEXT_CHARACTERS)
  const parsed = parseRoleStreamLine(
    wireLine({
      type: "assistant",
      message: {
        id: "msg_exact",
        model: "claude-haiku-5-5",
        stopReason: "end_turn",
        content: [{ type: "text", text }],
      },
    }),
  )
  if (parsed.kind !== "event" || parsed.event.kind !== "assistant") {
    throw new Error("expected an assistant event")
  }
  expect(parsed.event.text).toBe(text)
})

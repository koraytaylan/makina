import { describe, expect, test } from "bun:test"
import { parseModelRef, relaySessionText, sendSessionNotice } from "../src/sessions.ts"

describe("model id parsing", () => {
  test("parses provider/model", () => {
    expect(parseModelRef("anthropic/claude-haiku-5.5")).toEqual({
      providerID: "anthropic",
      id: "claude-haiku-5.5",
    })
  })

  test("parses provider/model#variant", () => {
    expect(parseModelRef("anthropic/claude-haiku-5.5#high")).toEqual({
      providerID: "anthropic",
      id: "claude-haiku-5.5",
      variant: "high",
    })
  })
})

describe("worker progress relay", () => {
  test("relays completed text only for the watched session and only once", async () => {
    const received: string[] = []
    const source = {
      subscribe: async function* () {
        yield { type: "session.text.ended", data: { sessionID: "other", assistantMessageID: "m0", text: "ignore" } }
        yield { type: "session.reasoning.ended", data: { sessionID: "worker", assistantMessageID: "m1", text: "private" } }
        yield { type: "session.text.ended", data: { sessionID: "worker", assistantMessageID: "m1", text: "visible update" } }
        yield { type: "session.text.ended", data: { sessionID: "worker", assistantMessageID: "m1", text: "duplicate" } }
      },
    }

    const stop = relaySessionText(source, "worker", (text) => received.push(text))
    await new Promise((resolve) => setTimeout(resolve, 0))
    stop()

    expect(received).toEqual(["visible update"])
  })
})

describe("session notices", () => {
  test("uses a synthetic message instead of scheduling another model turn", async () => {
    let synthetic: Record<string, unknown> | undefined
    let prompted = false
    await sendSessionNotice({
      synthetic: async (input) => { synthetic = input },
      prompt: async () => { prompted = true },
    }, "session-1", "Approval complete")

    expect(synthetic).toEqual({ sessionID: "session-1", text: "Approval complete" })
    expect(prompted).toBe(false)
  })
})

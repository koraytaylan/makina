import { describe, expect, test } from "bun:test"
import { NOTE_FRAME, notifier, parseModelRef, REPORT_FRAME } from "../src/sessions.ts"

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

describe("invoking-chat notifier", () => {
  test("note frames the status line as synthetic and logs it", async () => {
    let synthetic: Record<string, unknown> | undefined
    const logged: string[] = []
    const api = {
      prompt: async () => ({}),
      synthetic: async (input: Record<string, unknown>) => {
        synthetic = input
      },
    }
    notifier(api, "session-1", (message) => logged.push(message)).note("plan 0004: authoring session author-1 started")
    await new Promise((resolve) => setTimeout(resolve, 0)) // the synthetic call is fire-and-forget

    expect(synthetic).toMatchObject({ sessionID: "session-1" })
    expect(String(synthetic?.text)).toStartWith(NOTE_FRAME)
    expect(String(synthetic?.text)).toContain("plan 0004: authoring session author-1 started")
    expect(logged).toEqual(["plan 0004: authoring session author-1 started"])
  })

  test("note stays in the log when the host has no synthetic api", async () => {
    const logged: string[] = []
    notifier({ prompt: async () => ({}) }, "session-1", (message) => logged.push(message)).note("factory started")
    await new Promise((resolve) => setTimeout(resolve, 0))

    expect(logged).toEqual(["factory started"])
  })

  test("report relays through a framed prompt", async () => {
    let prompted: Record<string, unknown> | undefined
    const api = {
      prompt: async (input: Record<string, unknown>) => {
        prompted = input
      },
    }
    await notifier(api, "session-1", () => {}).report("Makina plan authoring report:\n\napproved", "queue")

    expect(prompted).toMatchObject({ sessionID: "session-1", delivery: "queue" })
    expect(String(prompted?.text)).toStartWith(REPORT_FRAME)
    expect(String(prompted?.text)).toContain("Makina plan authoring report:\n\napproved")
  })
})
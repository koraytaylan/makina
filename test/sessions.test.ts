import { describe, expect, test } from "bun:test"
import { extractReplyAfter, notifier, parseModelRef, promptAndExtract, spawnSession, REPORT_FRAME, type SessionApi } from "../src/sessions.ts"

const conversation = (messages: Array<[string, string]>): unknown[] =>
  messages.map(([type, text], index) => ({ type, id: `msg-${index}`, content: [{ type: "text", text }] }))

describe("reply extraction", () => {
  const prompt = "the packet text"

  test("returns the assistant reply that follows the submitted prompt", () => {
    const messages = conversation([
      ["user", "something earlier"],
      ["assistant", "an earlier reply"],
      ["user", prompt],
      ["assistant", "the answer to the packet"],
    ])
    expect(extractReplyAfter(messages, prompt)?.text).toBe("the answer to the packet")
  })

  test("a user interjection after the reply does not hijack the extraction", () => {
    const messages = conversation([
      ["user", prompt],
      ["assistant", "the answer to the packet"],
      ["user", "hey, also keep an eye on style"],
      ["assistant", "Noted — the factory keeps going."],
    ])
    expect(extractReplyAfter(messages, prompt)?.text).toBe("the answer to the packet")
  })

  test("a retry of the same packet uses the latest submission", () => {
    const messages = conversation([
      ["user", prompt],
      ["assistant", "interrupted mid-turn"],
      ["user", prompt],
      ["assistant", "the retry answer"],
    ])
    expect(extractReplyAfter(messages, prompt)?.text).toBe("the retry answer")
  })

  test("falls back to the last assistant message when the prompt is not in the context", () => {
    const messages = conversation([
      ["user", "a reshaped prompt the host rewrote"],
      ["assistant", "the only reply"],
    ])
    expect(extractReplyAfter(messages, prompt)?.text).toBe("the only reply")
  })

  test("returns undefined when no assistant reply follows the prompt", () => {
    const messages = conversation([["user", prompt]])
    expect(extractReplyAfter(messages, prompt)).toBeUndefined()
  })
})

describe("invoking-chat notifier", () => {
  test("report frames the final report as a prompt with the requested delivery", async () => {
    let prompted: Record<string, unknown> | undefined
    const logged: string[] = []
    const api = { prompt: async (input: Record<string, unknown>) => { prompted = input } }
    await notifier(api, "session-1", (message) => logged.push(message)).report("Makina factory report:\n\ndone", "queue")

    expect(prompted).toMatchObject({ sessionID: "session-1", delivery: "queue" })
    expect(String(prompted?.text)).toStartWith(REPORT_FRAME)
    expect(String(prompted?.text)).toContain("Makina factory report:\n\ndone")
  })

  test("report defaults to steer delivery", async () => {
    let prompted: Record<string, unknown> | undefined
    await notifier({ prompt: async (input: Record<string, unknown>) => { prompted = input } }, "session-1", () => {}).report("done")
    expect(prompted).toMatchObject({ delivery: "steer" })
  })
})

describe("promptAndExtract", () => {
  /** Simulates the invoking session: every prompt lands as a user message,
   *  gets its reply, and a user interjection with its own reply follows. */
  class Fake implements SessionApi {
    turns: Array<[string, string]> = []
    prompts: Array<Record<string, unknown>> = []
    failNext = 0

    async create(): Promise<{ id: string }> {
      throw new Error("unexpected create")
    }

    async remove(): Promise<void> {
      throw new Error("unexpected remove")
    }

    async get(): Promise<Record<string, unknown>> {
      return {}
    }

    async prompt(input: Record<string, unknown>): Promise<unknown> {
      this.prompts.push(input)
      if (this.failNext > 0) {
        this.failNext--
        throw new Error("model hiccup")
      }
      this.turns.push(["user", String(input.text ?? "")])
      this.turns.push(["assistant", `reply to: ${String(input.text ?? "")}`])
      this.turns.push(["user", "hey, an interjection"])
      this.turns.push(["assistant", "Noted."])
      return {}
    }

    async wait(): Promise<unknown> {
      return undefined
    }

    async context(): Promise<readonly unknown[]> {
      return conversation(this.turns)
    }
  }

  test("returns the reply that answers the submitted prompt, ignoring the later interjection", async () => {
    const api = new Fake()
    const reply = await promptAndExtract(api, "s1", "do a thing", { retries: 1, backoffMs: 1 })
    expect(reply).toBe("reply to: do a thing")
  })

  test("retries transient failures with backoff and then succeeds", async () => {
    const api = new Fake()
    api.failNext = 2
    const reply = await promptAndExtract(api, "s1", "do a thing", { retries: 3, backoffMs: 1 })
    expect(reply).toBe("reply to: do a thing")
    expect(api.prompts).toHaveLength(3)
  })

  test("gives up after exhausting retries", async () => {
    const api = new Fake()
    api.failNext = 99
    await expect(promptAndExtract(api, "s1", "do a thing", { retries: 2, backoffMs: 1 })).rejects.toThrow(/transient retries/)
  })

  test("stamps the delivery on every prompt when one is given", async () => {
    const api = new Fake()
    await promptAndExtract(api, "s1", "do a thing", { retries: 1, backoffMs: 1, delivery: "queue" })
    expect(api.prompts[0]).toMatchObject({ sessionID: "s1", text: "do a thing", delivery: "queue" })
  })
})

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

describe("spawnSession", () => {
  test("spawns a child session with the parsed model ref", async () => {
    let created: Record<string, unknown> | undefined
    const api = { create: async (input?: Record<string, unknown>) => { created = input; return { id: "child-1" } } } as unknown as SessionApi
    const id = await spawnSession(api, { parentID: "s1", title: "dev", directory: "/wt", agent: "build", permissions: [], model: "test/m#high" })
    expect(id).toBe("child-1")
    expect(created).toMatchObject({
      parentID: "s1",
      title: "dev",
      agent: "build",
      location: { directory: "/wt" },
      permissions: [],
      model: { providerID: "test", id: "m", variant: "high" },
    })
  })

  test("refuses to spawn a model-less child session", async () => {
    const api = { create: async () => ({ id: "x" }) } as unknown as SessionApi
    await expect(
      spawnSession(api, { parentID: "s1", title: "dev", directory: "/wt", agent: "build", permissions: [], model: "" }),
    ).rejects.toThrow(/model-less/)
  })
})
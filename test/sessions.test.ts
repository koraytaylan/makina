import { describe, expect, test } from "bun:test"
import { noop } from "../src/noop.ts"
import {
  extractReplyAfter,
  notifier,
  parseModelRef,
  promptAndExtract,
  REPORT_FRAME,
  type SessionApi,
  spawnSession,
} from "../src/sessions.ts"

const regexPattern1 = /model-less/u
const regexPattern2 = /transient retries/u

const EXPECTED_PROMPTS_PER_RETRY_FLOW = 3
const TRANSIENT_FAILURE_EXHAUSTION_COUNT = 99

const conversation = (messages: [string, string][]): unknown[] =>
  messages.map(([type, text], index) => ({
    type,
    id: `msg-${index}`,
    content: [{ type: "text", text }],
  }))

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

describe("multi-step reply extraction", () => {
  const prompt = "the packet text"
  test("returns the final answer after tool-driven continuations", () => {
    const messages = conversation([
      ["user", prompt],
      ["assistant", "I will inspect the files."],
      ["assistant", "the final verdict"],
      ["user", "an interjection"],
      ["assistant", "an unrelated reply"],
    ])
    expect(extractReplyAfter(messages, prompt)?.text).toBe("the final verdict")
  })

  test("admission IDs match transformed prompts without reusing old answers", () => {
    const messages = conversation([
      ["user", "rewritten by a prompt hook"],
      ["assistant", "the final verdict"],
    ])
    expect(extractReplyAfter(messages, prompt, "msg-0")?.text).toBe("the final verdict")
    expect(extractReplyAfter(messages, prompt, "missing-id")).toBeUndefined()
  })
})

describe("invoking-chat notifier", () => {
  test("report frames the final report as a prompt with the requested delivery", async () => {
    let prompted: Record<string, unknown> | undefined
    const logged: string[] = []
    const api = {
      prompt: (input: Record<string, unknown>) =>
        Promise.resolve().then(() => {
          prompted = input
        }),
    }
    await notifier(api, "session-1", (message) => logged.push(message)).report(
      "Makina factory report:\n\ndone",
      "queue",
    )

    expect(prompted).toMatchObject({
      sessionID: "session-1",
      delivery: "queue",
    })
    expect(String(prompted?.text)).toStartWith(REPORT_FRAME)
    expect(String(prompted?.text)).toContain("Makina factory report:\n\ndone")
  })

  test("report defaults to steer delivery", async () => {
    let prompted: Record<string, unknown> | undefined
    await notifier(
      {
        prompt: (input: Record<string, unknown>) =>
          Promise.resolve().then(() => {
            prompted = input
          }),
      },
      "session-1",
      noop,
    ).report("done")
    expect(prompted).toMatchObject({ delivery: "steer" })
  })
})

/** Simulates the invoking session: every prompt lands as a user message,
 *  gets its reply, and a user interjection with its own reply follows. */
class Fake implements SessionApi {
  turns: [string, string][] = []
  prompts: Record<string, unknown>[] = []
  failNext = 0

  create(): Promise<{ id: string }> {
    return Promise.reject(new Error("unexpected create"))
  }

  remove(): Promise<void> {
    return Promise.reject(new Error("unexpected remove"))
  }

  get(): Promise<Record<string, unknown>> {
    return Promise.resolve({})
  }

  prompt(input: Record<string, unknown>): Promise<unknown> {
    this.prompts.push(input)
    if (this.failNext > 0) {
      this.failNext--
      return Promise.reject(new Error("model hiccup"))
    }
    this.turns.push(["user", String(input.text ?? "")])
    this.turns.push(["assistant", `reply to: ${String(input.text ?? "")}`])
    this.turns.push(["user", "hey, an interjection"])
    this.turns.push(["assistant", "Noted."])
    return Promise.resolve({})
  }

  wait(): Promise<unknown> {
    return Promise.resolve(undefined)
  }

  context(): Promise<readonly unknown[]> {
    return Promise.resolve(conversation(this.turns))
  }
}

test("returns the reply that answers the submitted prompt, ignoring the later interjection", async () => {
  const api = new Fake()
  const reply = await promptAndExtract(api, "s1", "do a thing", {
    retries: 1,
    backoffMs: 1,
  })
  expect(reply).toBe("reply to: do a thing")
})

test("retries transient failures with backoff and then succeeds", async () => {
  const api = new Fake()
  api.failNext = 2
  const reply = await promptAndExtract(api, "s1", "do a thing", {
    retries: 3,
    backoffMs: 1,
  })
  expect(reply).toBe("reply to: do a thing")
  expect(api.prompts).toHaveLength(EXPECTED_PROMPTS_PER_RETRY_FLOW)
})

test("gives up after exhausting retries", async () => {
  const api = new Fake()
  api.failNext = TRANSIENT_FAILURE_EXHAUSTION_COUNT
  await expect(
    promptAndExtract(api, "s1", "do a thing", { retries: 2, backoffMs: 1 }),
  ).rejects.toThrow(regexPattern2)
})

test("a session that produced no new answer cannot reuse an earlier acceptance", async () => {
  const api = new Fake()
  api.turns = [["assistant", '{"verdict":"ACCEPT","findings":[]}']]
  api.prompt = () => Promise.resolve({})
  await expect(
    promptAndExtract(api, "s1", "new packet", { retries: 1, backoffMs: 1 }),
  ).rejects.toThrow("no assistant reply")
})

test("stamps the delivery on every prompt when one is given", async () => {
  const api = new Fake()
  await promptAndExtract(api, "s1", "do a thing", {
    retries: 1,
    backoffMs: 1,
    delivery: "queue",
  })
  expect(api.prompts[0]).toMatchObject({
    sessionID: "s1",
    text: "do a thing",
    delivery: "queue",
  })
})

describe("model id parsing", () => {
  test("keeps the full namespaced model id", () => {
    expect(parseModelRef("openrouter/meta-llama/llama-4#high")).toEqual({
      providerID: "openrouter",
      id: "meta-llama/llama-4",
      variant: "high",
    })
  })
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
    const api = {
      create: (input?: Record<string, unknown>) =>
        Promise.resolve().then(() => {
          created = input
          return { id: "child-1" }
        }),
    } as unknown as SessionApi
    const id = await spawnSession(api, {
      parentID: "s1",
      title: "dev",
      directory: "/wt",
      agent: "build",
      permissions: [],
      model: "test/m#high",
    })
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
      spawnSession(api, {
        parentID: "s1",
        title: "dev",
        directory: "/wt",
        agent: "build",
        permissions: [],
        model: "",
      }),
    ).rejects.toThrow(regexPattern1)
  })
})

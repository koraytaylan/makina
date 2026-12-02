import { describe, expect, test } from "bun:test"
import { IMPLEMENT_COMMAND_NAME } from "@makina/core/commandText.ts"
import { SESSION_ID_FIELD } from "@makina/core/externalKeys.ts"
import { promptAndExtract } from "@makina/core/promptTurn.ts"
import { NOTICE_FRAME, notifier, REPORT_FRAME } from "@makina/core/sessionActivity.ts"
import { extractReplyAfter } from "@makina/core/turnTranscript.ts"
import { OPENCODE_MODEL_GRAMMAR } from "../src/modelGrammar.ts"
import { conversation, Fake } from "./fakeSessionApi.ts"
import { SHORT_TURN_TIMEOUT_MS } from "./sessionsHarness.ts"

const EXPECTED_PROMPTS_PER_RETRY_FLOW = 3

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

test("native user text identifies the packet without an admission ID", () => {
  const prompt = "the packet text"
  expect(
    extractReplyAfter(
      [
        { type: "user", id: "native-user", text: prompt },
        {
          type: "assistant",
          id: "native-answer",
          text: "packet verdict",
        },
        { type: "user", id: "interjection", text: "something else" },
        {
          type: "assistant",
          id: "other-answer",
          text: "unrelated answer",
        },
      ],
      prompt,
    )?.text,
  ).toBe("packet verdict")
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
    const api = {
      modelGrammar: OPENCODE_MODEL_GRAMMAR,
      prompt: (input: Record<string, unknown>) =>
        Promise.resolve().then(() => {
          prompted = input
        }),
    }
    await notifier(api, "session-1").report("Makina factory report:\n\ndone", "queue")

    expect(prompted).toMatchObject({
      [SESSION_ID_FIELD]: "session-1",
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
    ).report("done")
    expect(prompted).toMatchObject({ delivery: "steer" })
  })
})

describe("invoking-chat notices", () => {
  test("a notice is a non-resuming synthetic message and never admits a model turn", async () => {
    const synthetic: Record<string, unknown>[] = []
    let prompted = false
    const api = {
      modelGrammar: OPENCODE_MODEL_GRAMMAR,
      prompt: () => {
        prompted = true
        return Promise.resolve()
      },
      synthetic: (input: Record<string, unknown>) => {
        synthetic.push(input)
        return Promise.resolve()
      },
    }
    await notifier(api, "session-1").notice(`Usage: /${IMPLEMENT_COMMAND_NAME} <plan>`)
    expect(prompted).toBe(false)
    expect(synthetic).toEqual([
      {
        [SESSION_ID_FIELD]: "session-1",
        text: `${NOTICE_FRAME}\nUsage: /${IMPLEMENT_COMMAND_NAME} <plan>`,
        description: `Usage: /${IMPLEMENT_COMMAND_NAME} <plan>`,
        metadata: { source: "makina" },
        delivery: "steer",
        resume: false,
      },
    ])
    expect(String(synthetic[0]?.text)).not.toContain(REPORT_FRAME)
  })

  test("a notice falls back to a framed relay prompt when synthetic messages are unavailable", async () => {
    let prompted: Record<string, unknown> | undefined
    const api = {
      modelGrammar: OPENCODE_MODEL_GRAMMAR,
      prompt: (input: Record<string, unknown>) => {
        prompted = input
        return Promise.resolve()
      },
    }
    await notifier(api, "session-1").notice("Stop requested")
    expect(prompted).toMatchObject({ [SESSION_ID_FIELD]: "session-1", delivery: "steer" })
    expect(String(prompted?.text)).toBe(`${REPORT_FRAME}\n\nStop requested`)
  })

  test("a stalled notice is bounded and aborts its request", async () => {
    let signal: AbortSignal | undefined
    const api = {
      modelGrammar: OPENCODE_MODEL_GRAMMAR,
      prompt: () => Promise.reject(new Error("unexpected prompt")),
      synthetic: (_input: unknown, options?: { signal?: AbortSignal }) => {
        signal = options?.signal
        return new Promise(() => undefined)
      },
    }
    await expect(notifier(api, "parent", SHORT_TURN_TIMEOUT_MS).notice("refused")).rejects.toThrow(
      "timed out",
    )
    expect(signal?.aborted).toBe(true)
  })
})

test("a stalled final report admission is bounded and aborts its request", async () => {
  let signal: AbortSignal | undefined
  const api = {
    modelGrammar: OPENCODE_MODEL_GRAMMAR,
    prompt: (_input: unknown, options?: { signal?: AbortSignal }) => {
      signal = options?.signal
      return new Promise(() => undefined)
    },
  }
  await expect(notifier(api, "parent", SHORT_TURN_TIMEOUT_MS).report("completed")).rejects.toThrow(
    "timed out",
  )
  expect(signal?.aborted).toBe(true)
})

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

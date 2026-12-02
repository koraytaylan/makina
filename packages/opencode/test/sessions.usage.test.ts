import { expect, test } from "bun:test"
import { promptAndExtract } from "@makina/core/promptTurn.ts"
import { isSessionLostError } from "@makina/core/sessionFailure.ts"
import { SessionLostError } from "@makina/core/sessionLostError.ts"
import { SessionNoReplyError } from "@makina/core/sessionNoReplyError.ts"
import type { TranscriptMessage } from "@makina/core/sessionShapes.ts"
import { SessionTurnError } from "@makina/core/sessionTurnError.ts"
import type { TokenTotals } from "@makina/core/tokenUsage.ts"
import { Fake } from "./fakeSessionApi.ts"

const TRANSIENT_RETRIES_PATTERN = /transient retries/u

const TRANSIENT_FAILURE_EXHAUSTION_COUNT = 99

const TURN_USAGE = {
  input: 100,
  output: 20,
  reasoning: 5,
  cacheRead: 1000,
  cacheWrite: 50,
}

test("reports the tokens a turn's new messages spent exactly once across a re-read", async () => {
  const api = new Fake()
  const baseContext = api.context.bind(api)
  api.context = async () => {
    const messages = [...(await baseContext())] as TranscriptMessage[]
    return messages.map((message, index) => {
      if (message.type === "assistant" && index === 1) {
        return { ...message, id: "msg-reply", tokens: TURN_USAGE }
      }
      return message
    })
  }
  let waits = 0
  api.wait = () => {
    waits += 1
    if (waits === 1) {
      return Promise.reject(new Error("wait transport failed"))
    }
    return Promise.resolve()
  }
  const reported: TokenTotals[] = []
  await promptAndExtract(api, "s1", "do a thing", {
    retries: 1,
    backoffMs: 1,
    onUsage: (tokens) => reported.push(tokens),
  })
  expect(reported).toEqual([
    { input: 100, output: 20, reasoning: 5, cacheRead: 1000, cacheWrite: 50 },
  ])
})

test("reports the tokens of a turn that failed, since the provider still charged them", async () => {
  const api = new Fake()
  api.context = () => {
    if (api.prompts.length === 0) {
      return Promise.resolve<readonly TranscriptMessage[]>([])
    }
    return Promise.resolve<readonly TranscriptMessage[]>([
      { id: "u1", type: "user", text: "do a thing" },
      {
        id: "a1",
        type: "assistant",
        text: "",
        error: { type: "x", message: "boom" },
        tokens: TURN_USAGE,
      },
    ])
  }
  const reported: TokenTotals[] = []
  await expect(
    promptAndExtract(api, "s1", "do a thing", {
      retries: 0,
      backoffMs: 1,
      onUsage: (tokens) => reported.push(tokens),
    }),
  ).rejects.toThrow(SessionTurnError)
  expect(reported).toHaveLength(1)
  expect(reported[0]?.output).toBe(TURN_USAGE.output)
})

test("gives up after exhausting retries", async () => {
  const api = new Fake()
  api.failNext = TRANSIENT_FAILURE_EXHAUSTION_COUNT
  await expect(
    promptAndExtract(api, "s1", "do a thing", { retries: 2, backoffMs: 1 }),
  ).rejects.toThrow(TRANSIENT_RETRIES_PATTERN)
})

test("a deleted role session fails fast as a recoverable session loss", async () => {
  const api = new Fake()
  api.context = () => Promise.reject(new Error("Session.NotFoundError: deleted by host"))
  let prompts = 0
  api.prompt = () => {
    prompts += 1
    return Promise.resolve({})
  }
  const failure = await promptAndExtract(api, "s1", "do a thing", {
    retries: 3,
    backoffMs: 1,
  }).catch((error: unknown) => error)
  expect(failure).toBeInstanceOf(SessionLostError)
  expect(isSessionLostError(failure)).toBe(true)
  expect(prompts).toBe(0)
})

test("a session that produced no new answer cannot reuse an earlier acceptance", async () => {
  const api = new Fake()
  api.turns = [["assistant", '{"verdict":"ACCEPT","findings":[]}']]
  api.prompt = () => Promise.resolve({})
  const failure = await promptAndExtract(api, "s1", "new packet", {
    retries: 1,
    backoffMs: 1,
  }).catch((error: unknown) => error)
  expect(failure).toBeInstanceOf(SessionNoReplyError)
  expect(String(failure)).toContain("no assistant reply")
})

test("completion retries do not resubmit already-admitted editing work", async () => {
  const api = new Fake()
  let waits = 0
  api.wait = () => {
    waits += 1
    if (waits === 1) {
      return Promise.reject(new Error("wait transport failed"))
    }
    return Promise.resolve(undefined)
  }
  expect(await promptAndExtract(api, "s1", "edit once", { retries: 1, backoffMs: 1 })).toBe(
    "reply to: edit once",
  )
  expect(api.prompts).toHaveLength(1)
  expect(waits).toBe(2)
})

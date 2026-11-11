import { expect, test } from "bun:test"
import { RETRY_BACKOFF_CEILING_MS } from "../src/backoff.ts"
import { isRecoverableRoleSession } from "../src/factoryRoleSessions.ts"
import { promptAndExtract } from "../src/promptTurn.ts"
import { SessionRejectedError } from "../src/sessionRejectedError.ts"
import type { TranscriptMessage } from "../src/sessionShapes.ts"
import type { SessionApi } from "../src/sessions.ts"
import { SessionTransportError } from "../src/sessionTransportError.ts"
import { SessionTurnError } from "../src/sessionTurnError.ts"
import { Fake } from "./fakeSessionApi.ts"
import { CONTEXT_ERROR } from "./sessionsHarness.ts"

/** A fake whose admitted turn ends with one assistant reply carrying `finish`, then an idle success. */
function finishedTurnApi(finish: string | undefined): Fake {
  const api = new Fake()
  let admitted = false
  api.prompt = (input) => {
    api.prompts.push(input)
    admitted = true
    return Promise.resolve({ id: "submitted" })
  }
  api.context = () => {
    let choice4: (
      | { type: "user"; id: string; text: string }
      | { text: string; finish?: string | undefined; type: "assistant"; id: string }
      | { type: "idle"; id: string; outcome: "succeeded" }
    )[]
    if (admitted) {
      choice4 = [
        { type: "user", id: "submitted", text: "review" },
        {
          type: "assistant",
          id: "reply",
          ...(finish !== undefined && { finish }),
          text: '{"verdict":"ACC',
        },
        { type: "idle" as const, id: "success", outcome: "succeeded" as const },
      ]
    } else {
      choice4 = []
    }
    return Promise.resolve<readonly TranscriptMessage[]>(choice4)
  }
  return api
}

test.each(["length", "content-filter"])(
  "a reply that ended with finish=%s surfaces the provider reason without retrying",
  async (finish) => {
    const api = finishedTurnApi(finish)
    const turn = promptAndExtract(api, "reviewer", "review", { retries: 3, backoffMs: 1 })
    await expect(turn).rejects.toBeInstanceOf(SessionTurnError)
    await expect(turn).rejects.toThrow(`assistant reply ended with finish=${finish}`)
    expect(api.prompts).toHaveLength(1)
  },
)

test.each(["unknown", undefined])(
  "a reply with finish=%p is still returned, since providers may not report a reason",
  async (finish) => {
    const api = finishedTurnApi(finish)
    expect(await promptAndExtract(api, "reviewer", "review", { retries: 3, backoffMs: 1 })).toBe(
      '{"verdict":"ACC',
    )
  },
)

/** A fake whose admitted turn ends with one failed assistant reply, carrying `error` when given. */
function failedTurnApi(error?: unknown): Fake {
  const api = new Fake()
  let admitted = false
  api.prompt = (input) => {
    api.prompts.push(input)
    admitted = true
    return Promise.resolve({ id: "submitted" })
  }
  api.context = () => {
    if (admitted) {
      return Promise.resolve<readonly TranscriptMessage[]>([
        { type: "user", id: "submitted", text: "review" },
        {
          type: "assistant",
          id: "failed",
          text: "",
          finish: "error",
          ...(error !== undefined && { error }),
        },
      ])
    }
    return Promise.resolve<readonly TranscriptMessage[]>([])
  }
  return api
}

test.each([
  ["no error field", undefined, "session.failed: host supplied no diagnostic"],
  ["an empty error object", {}, "session.failed: host supplied no diagnostic"],
  ["an empty error string", "", "session.failed: host supplied no diagnostic"],
  ["a string error", "provider exploded", "session.failed: provider exploded"],
])(
  "a failed reply with %s renders one consistent diagnostic shape",
  async (_label, error, text) => {
    const turn = promptAndExtract(failedTurnApi(error), "reviewer", "review", {
      retries: 0,
      backoffMs: 1,
    })
    await expect(turn).rejects.toBeInstanceOf(SessionTurnError)
    await expect(turn).rejects.toThrow(text)
  },
)

test("a provider connection failure is a fresh-session-recoverable failed turn, never resubmitted", async () => {
  const api = failedTurnApi({ type: "provider.transport", message: "getaddrinfo EAI_AGAIN host" })
  const turn = promptAndExtract(api, "developer", "implement", { retries: 2, backoffMs: 1 })
  await expect(turn).rejects.toBeInstanceOf(SessionTransportError)
  await expect(turn).rejects.toThrow("provider.transport: getaddrinfo EAI_AGAIN host")
  expect(api.prompts).toHaveLength(1)
  expect(isRecoverableRoleSession(await turn.catch((error: unknown) => error))).toBe(true)
  const permanent = promptAndExtract(
    failedTurnApi({ type: "provider.invalid-request", message: "context rejected" }),
    "developer",
    "implement",
    { retries: 2, backoffMs: 1 },
  )
  const failure = await permanent.catch((error: unknown) => error)
  expect(failure).toBeInstanceOf(SessionRejectedError)
  expect(failure).not.toBeInstanceOf(SessionTransportError)
  expect(isRecoverableRoleSession(failure)).toBe(false)
})

test("a recovered assistant continuation supersedes an earlier failed provider attempt in the same turn", async () => {
  const api = new Fake()
  let admitted = false
  api.prompt = () => {
    admitted = true
    return Promise.resolve({ id: "submitted" })
  }
  api.context = () => {
    if (admitted) {
      return Promise.resolve<readonly TranscriptMessage[]>([
        { type: "user", id: "submitted", text: "review" },
        { type: "assistant", id: "attempt", text: "", finish: "error", error: CONTEXT_ERROR },
        {
          type: "assistant",
          id: "success",
          finish: "stop",
          text: "valid recovery",
        },
      ])
    }
    return Promise.resolve<readonly TranscriptMessage[]>([])
  }
  expect(await promptAndExtract(api, "reviewer", "review", { retries: 3, backoffMs: 1 })).toBe(
    "valid recovery",
  )
})

test("explicit cancellation aborts a review request and interrupts the worker without resubmission", async () => {
  const api = new Fake()
  const ready = Promise.withResolvers<void>()
  const controller = new AbortController()
  let signal: AbortSignal | undefined
  const interrupted: string[] = []
  const sessionApi: SessionApi = api
  sessionApi.wait = (_input, options) => {
    signal = options?.signal
    ready.resolve()
    return new Promise(() => undefined)
  }
  sessionApi.interrupt = ({ sessionID }) => {
    interrupted.push(sessionID)
    return Promise.resolve(undefined)
  }
  const turn = promptAndExtract(api, "reviewer", "review", {
    retries: 1,
    backoffMs: 1,
    signal: controller.signal,
  })
  await ready.promise
  controller.abort()
  await expect(turn).rejects.toThrow("session turn interrupted")
  expect(signal?.aborted).toBe(true)
  expect(interrupted).toEqual(["reviewer"])
  expect(api.prompts).toHaveLength(1)
})

test("cancellation during the retry backoff stops the turn without waiting or resubmitting", async () => {
  const api = new Fake()
  api.failNext = 1
  const failed = Promise.withResolvers<void>()
  const controller = new AbortController()
  const sessionApi: SessionApi = api
  const prompt = api.prompt.bind(api)
  sessionApi.interrupt = () => Promise.resolve()
  sessionApi.prompt = (input) => {
    const result = prompt(input)
    failed.resolve()
    return result
  }
  const started = performance.now()
  const turn = promptAndExtract(api, "developer", "work", {
    retries: 1,
    backoffMs: RETRY_BACKOFF_CEILING_MS,
    signal: controller.signal,
  })
  await failed.promise
  controller.abort()
  await expect(turn).rejects.toThrow("session turn interrupted")
  expect(performance.now() - started).toBeLessThan(RETRY_BACKOFF_CEILING_MS)
  expect(api.prompts).toHaveLength(1)
})

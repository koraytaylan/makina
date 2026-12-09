import { expect, test } from "bun:test"
import { RETRY_BACKOFF_CEILING_MS } from "@makina/core/backoff.ts"
import { isRecoverableRoleSession } from "@makina/core/factoryRoleSessions.ts"
import { promptAndExtract } from "@makina/core/promptTurn.ts"
import { SessionContentFilterError } from "@makina/core/sessionContentFilterError.ts"
import { SessionInterruptedError } from "@makina/core/sessionInterruptedError.ts"
import { SessionQuotaError } from "@makina/core/sessionQuotaError.ts"
import { SessionRejectedError } from "@makina/core/sessionRejectedError.ts"
import type { TranscriptMessage } from "@makina/core/sessionShapes.ts"
import type { SessionApi } from "@makina/core/sessions.ts"
import { SessionTransportError } from "@makina/core/sessionTransportError.ts"
import { SessionTruncatedError } from "@makina/core/sessionTruncatedError.ts"
import { SessionTurnError } from "@makina/core/sessionTurnError.ts"
import { within } from "@makina/core/test/timing.ts"
import { Fake } from "./fakeSessionApi.ts"
import { CONTEXT_ERROR } from "./sessionsHarness.ts"

/** What a provider answers when the request would exceed the credit left beside the requests in flight. */
const QUOTA_ERROR = {
  type: "provider.quota",
  status: 402,
  message:
    "This request would exceed your available credits given your current in-flight requests.",
}

/** When a stop arrives, long before the wait a quota refusal owes is over. */
const STOP_DURING_WAIT_MS = 50

/** The shortest wait a quota refusal owes at a one millisecond retry backoff. */
const MINIMUM_QUOTA_WAIT_MS = 200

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

/** The error class each provider finish reason surfaces as. */
const FINISH_ERRORS = { length: SessionTruncatedError, "content-filter": SessionContentFilterError }

test.each(["length", "content-filter"] as const)(
  "a reply that ended with finish=%s surfaces the provider reason without retrying",
  async (finish) => {
    const api = finishedTurnApi(finish)
    const turn = promptAndExtract(api, "reviewer", "review", { retries: 3, backoffMs: 1 })
    await expect(turn).rejects.toBeInstanceOf(SessionTurnError)
    await expect(turn).rejects.toThrow(`assistant reply ended with finish=${finish}`)
    await expect(turn).rejects.toBeInstanceOf(FINISH_ERRORS[finish])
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

test("a reply blocked by the provider's content filter is a content-filter failure, never resubmitted", async () => {
  const api = failedTurnApi({
    type: "provider.content-filter",
    message: "Provider blocked the response",
  })
  const failure = await promptAndExtract(api, "developer", "implement", {
    retries: 2,
    backoffMs: 1,
  }).catch((error: unknown) => error)
  expect(failure).toBeInstanceOf(SessionContentFilterError)
  expect(failure).toBeInstanceOf(SessionTurnError)
  expect(String(failure)).toContain("provider.content-filter")
  expect(api.prompts).toHaveLength(1)
  expect(isRecoverableRoleSession(failure)).toBe(false)
})

test("a refusal for want of credit is a permanent rejection a fresh session may still get past, never resubmitted", async () => {
  const api = failedTurnApi(QUOTA_ERROR)
  const startedAt = performance.now()
  const failure = await promptAndExtract(api, "reviewer", "review", {
    retries: 2,
    backoffMs: 1,
  }).catch((error: unknown) => error)
  expect(performance.now() - startedAt).toBeGreaterThanOrEqual(MINIMUM_QUOTA_WAIT_MS)
  expect(failure).toBeInstanceOf(SessionQuotaError)
  expect(failure).toBeInstanceOf(SessionRejectedError)
  expect(String(failure)).toContain("provider.quota (HTTP 402)")
  expect(api.prompts).toHaveLength(1)
  expect(isRecoverableRoleSession(failure)).toBe(true)
})

test("a prompt refused at admission with HTTP 402 is the same recoverable quota refusal", async () => {
  const api = new Fake()
  api.prompt = (input) => {
    api.prompts.push(input)
    return Promise.reject({ status: 402, message: "payment required" })
  }
  const failure = await promptAndExtract(api, "reviewer", "review", {
    retries: 3,
    backoffMs: 0,
  }).catch((error: unknown) => error)
  expect(failure).toBeInstanceOf(SessionQuotaError)
  expect(api.prompts).toHaveLength(1)
})

test("a stop during the wait a quota refusal owes interrupts it at once", async () => {
  const controller = new AbortController()
  const turn = promptAndExtract(failedTurnApi(QUOTA_ERROR), "reviewer", "review", {
    retries: 2,
    backoffMs: 1000,
    signal: controller.signal,
  })
  setTimeout(() => controller.abort(), STOP_DURING_WAIT_MS)
  const startedAt = performance.now()
  await expect(turn).rejects.toBeInstanceOf(SessionInterruptedError)
  expect(performance.now() - startedAt).toBeLessThan(MINIMUM_QUOTA_WAIT_MS * 10)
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
  await within(ready.promise, "the turn's start")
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
  await within(failed.promise, "the failed first prompt")
  controller.abort()
  await expect(turn).rejects.toThrow("session turn interrupted")
  expect(performance.now() - started).toBeLessThan(RETRY_BACKOFF_CEILING_MS)
  expect(api.prompts).toHaveLength(1)
})

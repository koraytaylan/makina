import { expect, test } from "bun:test"
import { promptAndExtract } from "@makina/core/promptTurn.ts"
import { SessionRejectedError } from "@makina/core/sessionRejectedError.ts"
import type { TranscriptMessage } from "@makina/core/sessionShapes.ts"
import type { SessionApi } from "@makina/core/sessions.ts"
import { Fake } from "./fakeSessionApi.ts"
import { CONTEXT_ERROR, HTTP_STATUS } from "./sessionsHarness.ts"

const PERMANENT_HTTP_STATUSES = [
  HTTP_STATUS.badRequest,
  HTTP_STATUS.unauthorized,
  HTTP_STATUS.payloadTooLarge,
]

const TRANSIENT_HTTP_STATUSES = [
  HTTP_STATUS.requestTimeout,
  HTTP_STATUS.rateLimited,
  HTTP_STATUS.unavailable,
]

test.each(["assistant", "idle"])(
  "native %s errors retain permanent provider diagnostics without retrying or accepting partial text",
  async (kind) => {
    const api = new Fake()
    let admitted = false
    let waits = 0
    api.prompt = (input) => {
      api.prompts.push(input)
      admitted = true
      return Promise.resolve({ id: "submitted" })
    }
    api.wait = () => {
      waits += 1
      return Promise.resolve()
    }
    api.context = () => {
      if (admitted) {
        return Promise.resolve<readonly TranscriptMessage[]>([
          { type: "user", id: "submitted", text: "review" },
          {
            type: "assistant",
            id: "partial",
            text: "ACCEPT",
            finish: (kind === "assistant" && "error") || "stop",
            ...(kind === "assistant" && { error: CONTEXT_ERROR }),
          },
          ...[
            {
              type: "idle" as const,
              id: "failed",
              outcome: "failed" as const,
              error: CONTEXT_ERROR,
            },
          ].filter(() => kind === "idle"),
        ])
      }
      return Promise.resolve<readonly TranscriptMessage[]>([])
    }
    const failure = await promptAndExtract(api, "reviewer", "review", {
      retries: 3,
      backoffMs: 1,
    }).catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(SessionRejectedError)
    expect(String(failure)).toContain("provider.invalid-request (HTTP 400)")
    expect(String(failure)).toContain(CONTEXT_ERROR.message)
    expect(String(failure)).not.toContain(CONTEXT_ERROR.response.body)
    expect((failure as Error).cause).toBeUndefined()
    expect(String(failure)).not.toContain("no assistant reply")
    expect(api.prompts).toHaveLength(1)
    expect(waits).toBe(1)
  },
)

test("permanent admission errors are not retried, while uncertain transport admission remains idempotent", async () => {
  const api = new Fake()
  api.prompt = (input) => {
    api.prompts.push(input)
    return Promise.reject(CONTEXT_ERROR)
  }
  await expect(
    promptAndExtract(api, "reviewer", "review", { retries: 3, backoffMs: 1 }),
  ).rejects.toThrow("provider.invalid-request (HTTP 400)")
  expect(api.prompts).toHaveLength(1)
})

test.each(PERMANENT_HTTP_STATUSES)(
  "permanent HTTP %i admission failures do not spend retry budgets",
  async (status) => {
    const api = new Fake()
    api.prompt = (input) => {
      api.prompts.push(input)
      return Promise.reject({ status, message: "request rejected" })
    }
    await expect(
      promptAndExtract(api, "reviewer", "review", { retries: 3, backoffMs: 1 }),
    ).rejects.toThrow(`HTTP ${status}`)
    expect(api.prompts).toHaveLength(1)
  },
)

test.each(TRANSIENT_HTTP_STATUSES)(
  "HTTP %i transport failures retain bounded idempotent admission retries",
  async (status) => {
    const api = new Fake()
    const prompt = api.prompt.bind(api)
    let failed = false
    api.prompt = (input) => {
      if (failed) {
        return prompt(input)
      }
      failed = true
      api.prompts.push(input)
      return Promise.reject({ status, message: "temporarily unavailable" })
    }
    expect(await promptAndExtract(api, "reviewer", "review", { retries: 1, backoffMs: 1 })).toBe(
      "reply to: review",
    )
    expect(api.prompts).toHaveLength(2)
    expect(api.prompts[0]?.id).toBe(api.prompts[1]?.id)
  },
)

test("a native interrupted outcome stops the role without re-admitting its prompt", async () => {
  const fake = new Fake()
  const api: SessionApi = fake
  let admitted = false
  const interrupted: string[] = []
  api.prompt = (input) => {
    fake.prompts.push(input)
    admitted = true
    return Promise.resolve({ id: "submitted" })
  }
  api.context = () => {
    let choice2: (
      | { type: "user"; id: string; text: string }
      | { type: "idle"; id: string; outcome: "interrupted" }
    )[]
    if (admitted) {
      choice2 = [
        { type: "user", id: "submitted", text: "review" },
        { type: "idle" as const, id: "interrupted", outcome: "interrupted" as const },
      ]
    } else {
      choice2 = []
    }
    return Promise.resolve<readonly TranscriptMessage[]>(choice2)
  }
  api.interrupt = (input) => {
    interrupted.push(input.sessionID)
    return Promise.resolve()
  }
  await expect(
    promptAndExtract(api, "reviewer", "review", { retries: 3, backoffMs: 1 }),
  ).rejects.toThrow("session turn interrupted")
  expect(fake.prompts).toHaveLength(1)
  expect(interrupted).toEqual(["reviewer"])
})

test("historical errors and later user-turn failures do not poison a successful native-text prompt", async () => {
  const api = new Fake()
  let admitted = false
  const before: TranscriptMessage[] = [
    { type: "idle", id: "old-error", outcome: "failed" as const, error: CONTEXT_ERROR },
  ]
  api.prompt = (input) => {
    api.prompts.push(input)
    admitted = true
    return Promise.resolve({ id: "submitted" })
  }
  api.context = () => {
    let choice3: TranscriptMessage[]
    if (admitted) {
      choice3 = [
        ...before,
        { type: "user", id: "submitted", text: "review" },
        {
          type: "assistant",
          id: "recovered",
          finish: "stop",
          text: "current valid verdict",
        },
        { type: "idle" as const, id: "success", outcome: "succeeded" as const },
        { type: "user", id: "interjection", text: "unrelated turn" },
        {
          type: "idle",
          id: "unrelated-failure",
          outcome: "failed" as const,
          error: CONTEXT_ERROR,
        },
      ]
    } else {
      choice3 = before
    }
    return Promise.resolve<readonly TranscriptMessage[]>(choice3)
  }
  expect(await promptAndExtract(api, "reviewer", "review", { retries: 3, backoffMs: 1 })).toBe(
    "current valid verdict",
  )
})

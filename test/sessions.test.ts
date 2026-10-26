import { describe, expect, spyOn, test } from "bun:test"
import { access, mkdir, mkdtemp, realpath } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { buildDirectory } from "../src/execution.ts"
import { noop } from "../src/noop.ts"
import {
  COMPACTED_REPORT_REQUEST,
  extractReplyAfter,
  finishRoleSession,
  isSessionLostError,
  MAX_PROMPT_BACKOFF_MS,
  NOTICE_FRAME,
  notifier,
  parseModelRef,
  promptAndExtract,
  promptBackoffMs,
  REPORT_FRAME,
  resolveRoleModels,
  roleMilestone,
  type SessionApi,
  SessionLostError,
  SessionNoReplyError,
  SessionTurnError,
  selectedSessionModel,
  sessionCheckoutRoot,
  sessionDirectoryOf,
  spawnSession,
  startActivityHeartbeat,
  takeActivityWarnings,
  taskRoleApi,
} from "../src/sessions.ts"
import type { TokenTotals } from "../src/tokenUsage.ts"
import { initTestRepository, removeFixtures } from "./execution.ts"

const MODEL_LESS_PATTERN = /model-less/u
const TRANSIENT_RETRIES_PATTERN = /transient retries/u

const EXPECTED_PROMPTS_PER_RETRY_FLOW = 3
const TRANSIENT_FAILURE_EXHAUSTION_COUNT = 99
const SHORT_TURN_TIMEOUT_MS = 20
const HOURS_LONG_PROOF_MS = 28_800_000
const HEARTBEAT_INTERVAL_MS = 5
const HEARTBEAT_WAIT_MS = 200
const HEARTBEAT_QUEUE_MS = 50
const HEARTBEAT_MIN_CALLS = 2
const EXPIRED_WAIT_SLICES = 2
const EXPECTED_WAIT_SLICES = EXPIRED_WAIT_SLICES + 1
const LONG_BACKOFF_MS = 60_000
const HTTP_STATUS = {
  badRequest: 400,
  unauthorized: 401,
  payloadTooLarge: 413,
  requestTimeout: 408,
  rateLimited: 429,
  unavailable: 503,
}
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

test("native user text identifies the packet without an admission ID", () => {
  const prompt = "the packet text"
  expect(
    extractReplyAfter(
      [
        { type: "user", id: "native-user", text: prompt },
        {
          type: "assistant",
          id: "native-answer",
          content: [{ type: "text", text: "packet verdict" }],
        },
        { type: "user", id: "interjection", text: "something else" },
        {
          type: "assistant",
          id: "other-answer",
          content: [{ type: "text", text: "unrelated answer" }],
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
      prompt: (input: Record<string, unknown>) =>
        Promise.resolve().then(() => {
          prompted = input
        }),
    }
    await notifier(api, "session-1").report("Makina factory report:\n\ndone", "queue")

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
    ).report("done")
    expect(prompted).toMatchObject({ delivery: "steer" })
  })
})

describe("invoking-chat notices", () => {
  test("a notice is a non-resuming synthetic message and never admits a model turn", async () => {
    const synthetic: Record<string, unknown>[] = []
    let prompted = false
    const api = {
      prompt: () => {
        prompted = true
        return Promise.resolve()
      },
      synthetic: (input: Record<string, unknown>) => {
        synthetic.push(input)
        return Promise.resolve()
      },
    }
    await notifier(api, "session-1").notice("Usage: /makina-implement <plan>")
    expect(prompted).toBe(false)
    expect(synthetic).toEqual([
      {
        sessionID: "session-1",
        text: `${NOTICE_FRAME}\nUsage: /makina-implement <plan>`,
        description: "Usage: /makina-implement <plan>",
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
      prompt: (input: Record<string, unknown>) => {
        prompted = input
        return Promise.resolve()
      },
    }
    await notifier(api, "session-1").notice("Stop requested")
    expect(prompted).toMatchObject({ sessionID: "session-1", delivery: "steer" })
    expect(String(prompted?.text)).toBe(`${REPORT_FRAME}\n\nStop requested`)
  })

  test("a stalled notice is bounded and aborts its request", async () => {
    let signal: AbortSignal | undefined
    const api = {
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

const TURN_USAGE = {
  input: 100,
  output: 20,
  reasoning: 5,
  cache: { read: 1000, write: 50 },
}

test("reports the tokens a turn's new messages spent exactly once across a re-read", async () => {
  const api = new Fake()
  const baseContext = api.context.bind(api)
  api.context = async () => {
    const messages = [...(await baseContext())] as Record<string, unknown>[]
    return messages.map((message, index) =>
      message.type === "assistant" && index === 1
        ? { ...message, id: "msg-reply", tokens: TURN_USAGE }
        : message,
    )
  }
  let waits = 0
  api.wait = () => {
    waits++
    return waits === 1 ? Promise.reject(new Error("wait transport failed")) : Promise.resolve()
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
  api.context = () =>
    Promise.resolve(
      api.prompts.length === 0
        ? []
        : [
            { id: "u1", type: "user", content: [{ type: "text", text: "do a thing" }] },
            {
              id: "a1",
              type: "assistant",
              error: { type: "x", message: "boom" },
              tokens: TURN_USAGE,
            },
          ],
    )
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
    prompts++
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
    waits++
    return waits === 1
      ? Promise.reject(new Error("wait transport failed"))
      : Promise.resolve(undefined)
  }
  expect(await promptAndExtract(api, "s1", "edit once", { retries: 1, backoffMs: 1 })).toBe(
    "reply to: edit once",
  )
  expect(api.prompts).toHaveLength(1)
  expect(waits).toBe(2)
})

/** Recorded failure shape: compaction drops the user request but retains its final answer and idle. */
function compactedTurn(outcome = "succeeded") {
  const api: SessionApi = new Fake()
  const request = { type: "user", id: "admitted", text: "repair integration" }
  const answer = {
    type: "assistant",
    id: "final",
    finish: "stop",
    content: [{ type: "text", text: "verified repair report" }],
  }
  const idle = {
    type: "idle",
    id: "idle",
    outcome,
    error: { type: "provider.invalid-request", message: "context rejected" },
  }
  const compacted: unknown[] = [
    { type: "compaction", id: "summary", status: "completed", summary: "ACCEPT is not a verdict" },
    answer,
    idle,
  ]
  let admitted = false
  let prompts = 0
  api.prompt = () => {
    admitted = true
    prompts++
    return Promise.resolve({ id: request.id })
  }
  api.context = () =>
    Promise.resolve(
      admitted
        ? compacted
        : [{ type: "assistant", id: "old", content: [{ type: "text", text: "stale ACCEPT" }] }],
    )
  api.ownsCompactedTurn = (input) =>
    admitted && input.sessionID === "architect" && input.promptID === request.id
  api.interrupt = () => Promise.resolve()
  return { api, request, answer, idle, compacted, prompts: () => prompts }
}

test("fresh compaction recovers a host-correlated final reply without resubmission", async () => {
  const h = compactedTurn()
  h.compacted.unshift({ type: "compaction", id: "first-summary", status: "completed" })
  expect(
    await promptAndExtract(h.api, "architect", h.request.text, { retries: 1, backoffMs: 1 }),
  ).toBe("verified repair report")
  expect(h.prompts()).toBe(1)
})

test.each(["failed", "interrupted"])(
  "compacted %s turns retain terminal outcomes instead of accepting partial text",
  async (outcome) => {
    const h = compactedTurn(outcome)
    await expect(
      promptAndExtract(h.api, "architect", h.request.text, { retries: 1, backoffMs: 1 }),
    ).rejects.toThrow(outcome === "failed" ? "context rejected" : "interrupted")
    expect(h.prompts()).toBe(1)
  },
)

/** Answer one report-recovery request after the compaction, visibly correlated by its own admission. */
function answerReportRecovery(h: ReturnType<typeof compactedTurn>, report: string): string[] {
  const texts: string[] = []
  const admit = h.api.prompt
  h.api.prompt = async (input, options) => {
    await admit(input, options)
    texts.push(String(input.text))
    if (texts.length > 1) {
      h.compacted.push(
        { type: "user", id: input.id, text: input.text },
        {
          type: "assistant",
          id: "report",
          finish: "stop",
          content: [{ type: "text", text: report }],
        },
        { type: "idle", id: "report-idle", outcome: "succeeded" },
      )
    }
    return { id: input.id }
  }
  return texts
}

test("missing admission evidence never adopts the compacted answer and asks once for the report", async () => {
  const h = compactedTurn()
  h.api.ownsCompactedTurn = undefined
  const texts = answerReportRecovery(h, "recovered repair report")
  expect(
    await promptAndExtract(h.api, "architect", h.request.text, { retries: 0, backoffMs: 1 }),
  ).toBe("recovered repair report")
  expect(texts).toEqual([h.request.text, COMPACTED_REPORT_REQUEST])
})

test("a report request hidden by another compaction fails without a third request", async () => {
  const h = compactedTurn()
  h.api.ownsCompactedTurn = undefined
  let prompts = 0
  const admit = h.api.prompt
  h.api.prompt = async (input, options) => {
    await admit(input, options)
    prompts += 1
    if (prompts > 1) {
      h.compacted.unshift({ type: "compaction", id: "again", status: "completed" })
    }
    return { id: input.id }
  }
  await expect(
    promptAndExtract(h.api, "architect", h.request.text, { retries: 0, backoffMs: 1 }),
  ).rejects.toThrow("no assistant reply")
  expect(prompts).toBe(2)
})

test("post-compaction observation retries preserve the original admission", async () => {
  const h = compactedTurn()
  const context = h.api.context
  let reads = 0
  h.api.context = (input, options) => {
    reads++
    return reads === 2 ? Promise.reject(new Error("context transport")) : context(input, options)
  }
  expect(
    await promptAndExtract(h.api, "architect", h.request.text, { retries: 1, backoffMs: 1 }),
  ).toBe("verified repair report")
  const expectedReads = 3
  expect(reads).toBe(expectedReads)
  expect(h.prompts()).toBe(1)
})

test("a later prompt hidden by compaction invalidates admission correlation", async () => {
  const h = compactedTurn()
  h.api.ownsCompactedTurn = () => false
  h.api.foreignAdmission = () => true
  await expect(
    promptAndExtract(h.api, "architect", h.request.text, { retries: 0, backoffMs: 1 }),
  ).rejects.toThrow("no assistant reply")
  expect(h.prompts()).toBe(1)
})

test("a surviving later user request cannot supply a compacted turn's answer", async () => {
  const h = compactedTurn()
  h.compacted.push({ type: "user", id: "later", text: "other request" }, h.answer)
  await expect(
    promptAndExtract(h.api, "architect", h.request.text, { retries: 0, backoffMs: 1 }),
  ).rejects.toThrow("no assistant reply")
})

test.each(["missing", "old", "running", "summary-only", "tool-only", "stale-answer"])(
  "%s compaction evidence cannot establish completion",
  async (kind) => {
    const h = compactedTurn()
    if (kind === "missing") h.compacted.shift()
    if (kind === "old") {
      const context = h.api.context
      let first = true
      h.api.context = (input, options) => {
        if (!first) return context(input, options)
        first = false
        return Promise.resolve([h.compacted[0], ...(kind === "old" ? [h.answer] : [])])
      }
    }
    if (kind === "running")
      h.compacted[0] = { type: "compaction", id: "running", status: "running" }
    if (kind === "summary-only") h.compacted.splice(1, 1)
    if (kind === "tool-only") h.compacted[1] = { ...h.answer, finish: "tool-calls" }
    if (kind === "stale-answer") {
      const context = h.api.context
      let first = true
      h.api.context = (input, options) => {
        if (!first) return context(input, options)
        first = false
        return Promise.resolve([h.answer])
      }
    }
    await expect(
      promptAndExtract(h.api, "architect", h.request.text, { retries: 0, backoffMs: 1 }),
    ).rejects.toThrow("no assistant reply")
  },
)

test("a transient baseline context read retries before any editing work is admitted", async () => {
  const api = new Fake()
  const context = api.context.bind(api)
  let reads = 0
  api.context = () => {
    reads++
    return reads === 1 ? Promise.reject(new Error("context transport failed")) : context()
  }
  expect(await promptAndExtract(api, "s1", "work", { retries: 1, backoffMs: 1 })).toBe(
    "reply to: work",
  )
  expect(api.prompts).toHaveLength(1)
})

test("ambiguous admission retries reuse one idempotency key", async () => {
  const api = new Fake()
  api.failNext = 1
  await promptAndExtract(api, "s1", "edit once", { retries: 1, backoffMs: 1 })
  expect(api.prompts[0]?.id).toBe(api.prompts[1]?.id)
})

const CONTEXT_ERROR = {
  type: "provider.invalid-request",
  status: 400,
  message: "The prompt is too long: 2285846, model maximum context length: 1048576",
  response: { body: "do-not-echo-sensitive-response-body" },
}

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
      waits++
      return Promise.resolve()
    }
    api.context = () =>
      Promise.resolve(
        admitted
          ? [
              { type: "user", id: "submitted", text: "review" },
              {
                type: "assistant",
                id: "partial",
                content: [{ type: "text", text: "ACCEPT" }],
                finish: kind === "assistant" ? "error" : "stop",
                ...(kind === "assistant" ? { error: CONTEXT_ERROR } : {}),
              },
              ...(kind === "idle"
                ? [{ type: "idle", id: "failed", outcome: "failed", error: CONTEXT_ERROR }]
                : []),
            ]
          : [],
      )
    const failure = await promptAndExtract(api, "reviewer", "review", {
      retries: 3,
      backoffMs: 1,
    }).catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(SessionTurnError)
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
      if (failed) return prompt(input)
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
  api.context = () =>
    Promise.resolve(
      admitted
        ? [
            { type: "user", id: "submitted", text: "review" },
            { type: "idle", id: "interrupted", outcome: "interrupted" },
          ]
        : [],
    )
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
  const before = [{ type: "idle", id: "old-error", outcome: "failed", error: CONTEXT_ERROR }]
  api.prompt = (input) => {
    api.prompts.push(input)
    admitted = true
    return Promise.resolve({ id: "submitted" })
  }
  api.context = () =>
    Promise.resolve(
      admitted
        ? [
            ...before,
            { type: "user", id: "submitted", text: "review" },
            {
              type: "assistant",
              id: "recovered",
              finish: "stop",
              content: [{ type: "text", text: "current valid verdict" }],
            },
            { type: "idle", id: "success", outcome: "succeeded" },
            { type: "user", id: "interjection", text: "unrelated turn" },
            { type: "idle", id: "unrelated-failure", outcome: "failed", error: CONTEXT_ERROR },
          ]
        : before,
    )
  expect(await promptAndExtract(api, "reviewer", "review", { retries: 3, backoffMs: 1 })).toBe(
    "current valid verdict",
  )
})

/** A fake whose admitted turn ends with one assistant reply carrying `finish`, then an idle success. */
function finishedTurnApi(finish: string | undefined): Fake {
  const api = new Fake()
  let admitted = false
  api.prompt = (input) => {
    api.prompts.push(input)
    admitted = true
    return Promise.resolve({ id: "submitted" })
  }
  api.context = () =>
    Promise.resolve(
      admitted
        ? [
            { type: "user", id: "submitted", text: "review" },
            {
              type: "assistant",
              id: "reply",
              ...(finish === undefined ? {} : { finish }),
              content: [{ type: "text", text: '{"verdict":"ACC' }],
            },
            { type: "idle", id: "success", outcome: "succeeded" },
          ]
        : [],
    )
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
  api.context = () =>
    Promise.resolve(
      admitted
        ? [
            { type: "user", id: "submitted", text: "review" },
            {
              type: "assistant",
              id: "failed",
              finish: "error",
              ...(error === undefined ? {} : { error }),
            },
          ]
        : [],
    )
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

test("a recovered assistant continuation supersedes an earlier failed provider attempt in the same turn", async () => {
  const api = new Fake()
  let admitted = false
  api.prompt = () => {
    admitted = true
    return Promise.resolve({ id: "submitted" })
  }
  api.context = () =>
    Promise.resolve(
      admitted
        ? [
            { type: "user", id: "submitted", text: "review" },
            { type: "assistant", id: "attempt", finish: "error", error: CONTEXT_ERROR },
            {
              type: "assistant",
              id: "success",
              finish: "stop",
              content: [{ type: "text", text: "valid recovery" }],
            },
          ]
        : [],
    )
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
    backoffMs: MAX_PROMPT_BACKOFF_MS,
    signal: controller.signal,
  })
  await failed.promise
  controller.abort()
  await expect(turn).rejects.toThrow("session turn interrupted")
  expect(performance.now() - started).toBeLessThan(MAX_PROMPT_BACKOFF_MS)
  expect(api.prompts).toHaveLength(1)
})

test.each(["developer", "reviewer", "architect", "orchestrator"])(
  "%s turns renew expired wait requests by default without interrupting or resubmitting work",
  async (role) => {
    const api = new Fake()
    const sessionApi: SessionApi = api
    const signals: AbortSignal[] = []
    const interrupted: string[] = []
    let waits = 0
    sessionApi.wait = (_input, options) => {
      waits++
      if (waits > EXPIRED_WAIT_SLICES) return Promise.resolve()
      const signal = options?.signal
      if (!signal) throw new Error("observation must be cancellable")
      signals.push(signal)
      return new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true })
      })
    }
    sessionApi.interrupt = ({ sessionID }) => {
      interrupted.push(sessionID)
      return Promise.resolve()
    }
    expect(
      await promptAndExtract(api, role, "keep working", {
        retries: 0,
        backoffMs: 0,
        requestTimeoutMs: SHORT_TURN_TIMEOUT_MS,
      }),
    ).toBe("reply to: keep working")
    expect(waits).toBe(EXPECTED_WAIT_SLICES)
    expect(signals.every((signal) => signal.aborted)).toBe(true)
    expect(api.prompts).toHaveLength(1)
    expect(interrupted).toEqual([])
  },
)

test("unbounded turns still bound stalled host requests without assigning a developer deadline", async () => {
  const api = new Fake()
  const sessionApi: SessionApi = api
  let signal: AbortSignal | undefined
  sessionApi.context = (_input: unknown, options?: { signal?: AbortSignal }) => {
    signal = options?.signal
    return new Promise(() => undefined)
  }
  await expect(
    promptAndExtract(api, "developer", "work", {
      retries: 0,
      backoffMs: 0,
      requestTimeoutMs: SHORT_TURN_TIMEOUT_MS,
    }),
  ).rejects.toThrow("host request timed out")
  expect(signal?.aborted).toBe(true)
  expect(api.prompts).toEqual([])
})

test("unbounded turns retry transport failures without resubmitting admitted work", async () => {
  const api = new Fake()
  let waits = 0
  api.wait = () => {
    waits++
    if (waits === 1) return Promise.reject(new Error("wait transport failed"))
    return Promise.resolve()
  }
  expect(
    await promptAndExtract(api, "developer", "work", {
      retries: 1,
      backoffMs: 0,
      requestTimeoutMs: SHORT_TURN_TIMEOUT_MS,
    }),
  ).toBe("reply to: work")
  expect(api.prompts).toHaveLength(1)
  expect(waits).toBe(2)
})

test("a developer without a turn deadline can still be explicitly interrupted", async () => {
  const api = new Fake()
  const sessionApi: SessionApi = api
  const waiting = Promise.withResolvers<void>()
  const interrupted = Promise.withResolvers<void>()
  sessionApi.wait = () => {
    waiting.resolve()
    return interrupted.promise
  }
  sessionApi.interrupt = () => {
    interrupted.reject(new Error("developer explicitly interrupted"))
    return Promise.resolve()
  }
  const turn = promptAndExtract(api, "developer", "work", {
    retries: 0,
    backoffMs: 0,
    requestTimeoutMs: SHORT_TURN_TIMEOUT_MS,
  })
  const cancelled = waiting.promise.then(() =>
    sessionApi.interrupt?.({ sessionID: "developer", resume: false }),
  )
  await expect(turn).rejects.toThrow("developer explicitly interrupted")
  await cancelled
  expect(api.prompts).toHaveLength(1)
})

test("a task tool's cancellation signal interrupts its unbounded developer without waiting for a deadline", async () => {
  const api = new Fake()
  const sessionApi: SessionApi = api
  const ready = Promise.withResolvers<void>()
  const stopped: string[] = []
  const controller = new AbortController()
  sessionApi.wait = () => {
    ready.resolve()
    return new Promise(() => undefined)
  }
  sessionApi.interrupt = ({ sessionID }) => {
    stopped.push(sessionID)
    return Promise.resolve()
  }
  const turn = promptAndExtract(api, "developer", "work", {
    retries: 0,
    backoffMs: 0,
    signal: controller.signal,
  })
  const cancel = ready.promise.then(() => controller.abort())
  await expect(turn).rejects.toThrow("session turn interrupted")
  await cancel
  expect(stopped).toEqual(["developer"])
  expect(api.prompts).toHaveLength(1)
})

test("task worker activity is returned via tool results instead of breaking the coordinator loop with new inputs", async () => {
  const messages: Record<string, unknown>[] = []
  const api = new Fake()
  const sessionApi: SessionApi = api
  sessionApi.synthetic = (input) => {
    messages.push(input)
    return Promise.resolve()
  }
  const scoped = taskRoleApi(api, "orchestrator")
  await roleMilestone(scoped, "orchestrator", "developer finished")
  await roleMilestone(scoped, "main", "task finished")
  await scoped.prompt({ sessionID: "developer", text: "build" })
  expect(messages).toHaveLength(1)
  expect(messages[0]?.sessionID).toBe("main")
  expect(api.prompts).toHaveLength(1)
})

test("scoped task activity warnings remain visible through the original host API", async () => {
  const api: SessionApi = new Fake()
  api.synthetic = () => Promise.reject(new Error("delivery failed"))
  const scoped = taskRoleApi(api, "orchestrator")
  await roleMilestone(scoped, "main", "task finished")
  expect(takeActivityWarnings(api, "main")).toEqual(["delivery failed"])
})

test("explicit cancellation interrupts unbounded role retry backoff without admitting another turn", async () => {
  const api = new Fake()
  const sessionApi: SessionApi = api
  const failed = Promise.withResolvers<void>()
  const controller = new AbortController()
  const interrupted: string[] = []
  sessionApi.wait = () => {
    failed.resolve()
    return Promise.reject(new Error("transport failed"))
  }
  sessionApi.interrupt = ({ sessionID }) => {
    interrupted.push(sessionID)
    return Promise.resolve()
  }
  const turn = promptAndExtract(api, "developer", "work", {
    retries: 1,
    backoffMs: LONG_BACKOFF_MS,
    signal: controller.signal,
  })
  await failed.promise
  const timer = setTimeout(() => controller.abort(), SHORT_TURN_TIMEOUT_MS)
  try {
    await expect(turn).rejects.toThrow("session turn interrupted")
  } finally {
    clearTimeout(timer)
  }
  expect(interrupted).toEqual(["developer"])
  expect(api.prompts).toHaveLength(1)
})

test("role milestones steer the existing turn without queuing follow-ups or waking an idle chat", async () => {
  const messages: Record<string, unknown>[] = []
  const api = {
    synthetic: (input: Record<string, unknown>) => {
      messages.push(input)
      return Promise.resolve(undefined)
    },
  } as unknown as SessionApi
  await roleMilestone(api, "parent", "review started", { childSessionID: "child" })
  expect(messages[0]).toMatchObject({
    sessionID: "parent",
    description: "review started",
    resume: false,
    delivery: "steer",
    metadata: { childSessionID: "child", source: "makina" },
  })
})

test("long tool activity heartbeats keep the invoking location active until work settles", async () => {
  const messages: Record<string, unknown>[] = []
  const progress: Record<string, unknown>[] = []
  const titles: string[] = []
  const api = {
    get: () => Promise.resolve({ title: "Original title" }),
    update: (input: { title: string }) => {
      titles.push(input.title)
      return Promise.resolve(undefined)
    },
    synthetic: async (input: Record<string, unknown>) => {
      messages.push(input)
      await Bun.sleep(HEARTBEAT_QUEUE_MS)
    },
  } as unknown as SessionApi
  const stop = startActivityHeartbeat(api, "main", "still working", {
    intervalMs: HEARTBEAT_INTERVAL_MS,
    notify: true,
    progress: (update) => {
      progress.push(update)
      return Promise.resolve()
    },
  })
  try {
    await Bun.sleep(HEARTBEAT_WAIT_MS)
  } finally {
    stop()
  }
  // The restore is ordered after any in-flight refresh, so let the title chain settle.
  await Bun.sleep(HEARTBEAT_QUEUE_MS)
  expect(messages.length).toBeGreaterThanOrEqual(HEARTBEAT_MIN_CALLS)
  expect(progress.length).toBeGreaterThanOrEqual(HEARTBEAT_MIN_CALLS)
  expect(titles.some((title) => title.startsWith("Original title ·"))).toBe(true)
  expect(titles.at(-1)).toBe("Original title")
  expect(messages[0]).toMatchObject({
    sessionID: "main",
    description: "still working",
    resume: false,
  })
})

test("visible activity descriptions preserve multiline task reports rather than a generic label", async () => {
  const messages: Record<string, unknown>[] = []
  const api = {
    synthetic: (input: Record<string, unknown>) => {
      messages.push(input)
      return Promise.resolve(undefined)
    },
  } as unknown as SessionApi
  const report = "Task add-result done: landed as abc\nProof passed; independent review accepted."
  await roleMilestone(api, "parent", report, { task: "add-result", stage: "done" })
  expect(messages[0]?.description).toBe(report)
  expect(messages[0]?.text).toBe(
    `[makina activity — informational only; the host owns execution]\n${report}`,
  )
  expect(messages[0]).toMatchObject({ resume: false, delivery: "steer" })
})

test("activity delivery errors are deduplicated and reported without changing execution", async () => {
  const api = {
    synthetic: () => Promise.reject(new Error("delivery failed")),
  } as unknown as SessionApi
  await roleMilestone(api, "parent", "started")
  await roleMilestone(api, "parent", "finished")
  expect(takeActivityWarnings(api, "parent")).toEqual(["delivery failed"])
  expect(takeActivityWarnings(api, "parent")).toEqual([])
})

test("a stalled interrupt is bounded and explicitly reports unconfirmed cancellation", async () => {
  const api = new Fake()
  const sessionApi: SessionApi = api
  sessionApi.interrupt = () => new Promise(() => undefined)
  await expect(finishRoleSession(api, "parent", "child", SHORT_TURN_TIMEOUT_MS)).rejects.toThrow(
    "cannot confirm interruption",
  )
})

test("hours-long work and completion retries have no overall deadline", async () => {
  const api = new Fake()
  const sessionApi: SessionApi = api
  let now = Date.now()
  const clock = spyOn(Date, "now").mockImplementation(() => now)
  let waits = 0
  const interrupted: string[] = []
  sessionApi.wait = () => {
    waits++
    now += HOURS_LONG_PROOF_MS
    return waits === 1 ? Promise.reject(new Error("temporary wait failure")) : Promise.resolve()
  }
  sessionApi.interrupt = ({ sessionID }) => {
    interrupted.push(sessionID)
    return Promise.resolve(undefined)
  }
  try {
    expect(
      await promptAndExtract(api, "reviewer", "soak test", {
        retries: 1,
        backoffMs: SHORT_TURN_TIMEOUT_MS,
      }),
    ).toBe("reply to: soak test")
  } finally {
    clock.mockRestore()
  }
  expect(api.prompts).toHaveLength(1)
  expect(waits).toBe(2)
  expect(interrupted).toEqual([])
})

test("unavailable cancellation cannot masquerade as successful timeout cleanup", async () => {
  const api = new Fake()
  await expect(finishRoleSession(api, "parent", "child")).rejects.toThrow(
    "host cancellation is unavailable",
  )
})

test("selected parent models preserve variants and refuse missing selection", async () => {
  const api = new Fake()
  api.get = async () => ({ model: { providerID: "openrouter", id: "org/model", variant: "high" } })
  expect(await selectedSessionModel(api, "parent")).toBe("openrouter/org/model#high")
  api.get = async () => ({})
  await expect(selectedSessionModel(api, "parent")).rejects.toThrow("select a model")
})

test("role models read the main-chat selection only for inheriting roles and check each model once", async () => {
  const api = new Fake()
  let reads = 0
  api.get = () => {
    reads += 1
    return Promise.resolve({})
  }
  const checked: string[] = []
  const available = (model: string) => {
    checked.push(model)
    return Promise.resolve(model !== "test/missing")
  }
  const roles = ["architect", "reviewer"] as const
  // Fully pinned roles never consult the invoking chat, so a missing selection cannot refuse them.
  const pinned = { architect: "test/a", reviewer: "test/a" }
  expect(
    await resolveRoleModels({ api, sessionId: "parent", roles, overrides: pinned, available }),
  ).toEqual(pinned)
  expect(reads).toBe(0)
  expect(checked).toEqual(["test/a"])
  await expect(
    resolveRoleModels({ api, sessionId: "parent", roles, overrides: {}, available }),
  ).rejects.toThrow("refused: select a model in the main chat")
  expect(reads).toBe(1)
  api.get = async () => ({ model: { providerID: "test", id: "missing" } })
  await expect(
    resolveRoleModels({
      api,
      sessionId: "parent",
      roles,
      overrides: { reviewer: "test/b" },
      available,
    }),
  ).rejects.toThrow(
    "refused: architect model test/missing is unavailable; select an available main-chat model or architect override",
  )
  await expect(
    resolveRoleModels({ api, sessionId: "parent", roles, overrides: {}, available }),
  ).rejects.toThrow(
    "refused: architect/reviewer model test/missing is unavailable; select an available main-chat model or architect/reviewer override",
  )
  // An unavailable configured override names its factory.toml entry, not the main-chat remedy.
  await expect(
    resolveRoleModels({
      api,
      sessionId: "parent",
      roles,
      overrides: { architect: "test/missing", reviewer: "test/a" },
      available,
    }),
  ).rejects.toThrow(
    'refused: factory.toml models.architect = "test/missing" is not an available model in this opencode',
  )
})

test("a malformed main-chat model is refused with the selection remedy, not a config error", async () => {
  const api = new Fake()
  api.get = async () => ({ model: { providerID: "bad provider", id: "x" } })
  const failure = await selectedSessionModel(api, "parent").then(
    () => undefined,
    (error: unknown) => error as Error,
  )
  expect(failure?.message.startsWith("refused:")).toBe(true)
  expect(failure?.message).toContain('"bad provider/x"')
})

test("finished children are stopped and retained, and interruption errors are not swallowed", async () => {
  const api = new Fake()
  const sessionApi: SessionApi = api
  const interrupted: string[] = []
  sessionApi.interrupt = ({ sessionID }) => {
    interrupted.push(sessionID)
    return Promise.resolve(undefined)
  }
  await finishRoleSession(api, "parent", "child")
  expect(interrupted).toEqual(["child"])
  sessionApi.interrupt = () => Promise.reject(new Error("cannot stop child"))
  await expect(finishRoleSession(api, "parent", "child")).rejects.toThrow("cannot stop child")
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

  test("keeps tag characters such as ':' in the model id", () => {
    expect(parseModelRef("ollama-cloud/deepseek-v4.1-flash:1017#max")).toEqual({
      providerID: "ollama-cloud",
      id: "deepseek-v4.1-flash:1017",
      variant: "max",
    })
  })
})

test("spawns a child session with the parsed model ref", async () => {
  let created: Record<string, unknown> | undefined
  let directory = "/parent"
  const operations: string[] = []
  let variables: Record<string, string> = {}
  const api = {
    create: (input?: Record<string, unknown>) =>
      Promise.resolve().then(() => {
        created = input
        operations.push("create")
        return { id: "child-1" }
      }),
    move: (input: { directory: string }) => {
      operations.push("move")
      directory = input.directory
      return Promise.resolve(undefined)
    },
    wait: () => {
      operations.push("wait")
      return Promise.resolve(undefined)
    },
    get: () => {
      operations.push("get")
      return Promise.resolve({ location: { directory } })
    },
    interrupt: () => Promise.resolve(undefined),
    environment: (input: { variables: Record<string, string> }) => {
      operations.push("environment")
      variables = input.variables
      return Promise.resolve()
    },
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
  expect(operations).toEqual(["get", "create", "move", "wait", "get", "environment"])
  expect(variables.CARGO_TARGET_DIR).toBe(`${buildDirectory("/wt")}/target`)
  await access(variables.TMPDIR)
  expect(directory).toBe("/wt")
  expect(created).toMatchObject({
    parentID: "s1",
    title: "dev · test/m#high",
    agent: "build",
    location: { directory: "/wt" },
    permissions: [],
    model: { providerID: "test", id: "m", variant: "high" },
  })
  await finishRoleSession(api, "s1", id)
  await expect(access(variables.TMPDIR)).rejects.toThrow()
})

test("a deleted parent session yields a durable parentless replacement child", async () => {
  const created: Record<string, unknown>[] = []
  let directory = ""
  const api = {
    create: (input?: Record<string, unknown>) =>
      Promise.resolve().then(() => {
        created.push(input ?? {})
        return { id: `child-${created.length}` }
      }),
    move: (input: { directory: string }) => {
      directory = input.directory
      return Promise.resolve(undefined)
    },
    wait: () => Promise.resolve(undefined),
    get: (input: { sessionID: string }) => {
      if (input.sessionID === "lost-parent")
        return Promise.reject(new Error("Session.NotFoundError: parent deleted"))
      return Promise.resolve({ location: { directory } })
    },
    interrupt: () => Promise.resolve(undefined),
    environment: () => Promise.resolve(),
  } as unknown as SessionApi
  const id = await spawnSession(api, {
    parentID: "lost-parent",
    title: "developer",
    directory: "/wt",
    agent: "build",
    permissions: [],
    model: "test/model",
  })
  expect(id).toBe("child-1")
  expect(created[0]).not.toHaveProperty("parentID")
  expect(created[0]).toMatchObject({ location: { directory: "/wt" } })
})

/** A fake host whose parent read succeeds but whose parented create fails with `createFailure`. */
function parentedCreateFailureApi(createFailure: Error): {
  api: SessionApi
  created: Record<string, unknown>[]
} {
  const created: Record<string, unknown>[] = []
  const api = {
    create: (input?: Record<string, unknown>) =>
      Promise.resolve().then(() => {
        created.push(input ?? {})
        if (input?.parentID) {
          throw createFailure
        }
        return { id: `child-${created.length}` }
      }),
    move: () => Promise.resolve(undefined),
    wait: () => Promise.resolve(undefined),
    get: () => Promise.resolve({ location: { directory: lostParentSpawn.directory } }),
    interrupt: () => Promise.resolve(undefined),
    environment: () => Promise.resolve(),
  } as unknown as SessionApi
  return { api, created }
}

const lostParentSpawn = {
  parentID: "racing-parent",
  title: "developer",
  directory: "/wt",
  agent: "build",
  permissions: [],
  model: "test/model#high",
}

test("a parent lost between the liveness probe and create retries once without a parent", async () => {
  const { api, created } = parentedCreateFailureApi(
    new Error("Session.NotFoundError: parent deleted"),
  )
  const id = await spawnSession(api, lostParentSpawn)
  expect(created).toHaveLength(2)
  expect(created[0]?.parentID).toBe("racing-parent")
  expect(created[1]).not.toHaveProperty("parentID")
  const { parentID: _parent, ...replacement } = created[0] ?? {}
  expect(created[1]).toEqual(replacement)
  expect(created[1]).toMatchObject({
    title: "developer · test/model#high",
    location: { directory: "/wt" },
    model: { providerID: "test", id: "model", variant: "high" },
  })
  expect(id).toBe("child-2")
})

test("a non-loss create failure under a live parent is surfaced without a parentless retry", async () => {
  const { api, created } = parentedCreateFailureApi(new Error("host offline"))
  await expect(spawnSession(api, lostParentSpawn)).rejects.toThrow("host offline")
  expect(created).toHaveLength(1)
})

test("finishing an already-deleted role session does not mask its outcome", async () => {
  const api = {
    interrupt: () => Promise.reject(new Error("Session.NotFoundError: already gone")),
    environment: () => Promise.resolve(),
    clearEnvironment: () => Promise.resolve(),
    synthetic: () => Promise.resolve({}),
  } as unknown as SessionApi
  await finishRoleSession(api, "parent", "deleted-child")
})

/** Spawn options shared by the setup-failure tests. */
const spawnOptions = {
  parentID: "parent",
  title: "developer",
  directory: "/wt",
  agent: "build",
  permissions: [],
  model: "test/model",
}
/** A fake host whose child never reaches `/wt`, with per-test capability overrides. */
const setupApi = (overrides: Record<string, unknown>): SessionApi =>
  ({
    create: () => Promise.resolve({ id: "child" }),
    move: () => Promise.resolve(),
    wait: () => Promise.resolve(),
    get: () => Promise.resolve({ location: { directory: "/parent" } }),
    interrupt: () => Promise.resolve(),
    environment: () => Promise.resolve(),
    remove: () => Promise.resolve(),
    ...overrides,
  }) as unknown as SessionApi

test("refuses a child whose host did not apply its worktree move", async () => {
  const removed: string[] = []
  const api = setupApi({
    remove: ({ sessionID }: { sessionID: string }) => {
      removed.push(sessionID)
      return Promise.resolve()
    },
  })
  await expect(spawnSession(api, spawnOptions)).rejects.toThrow("did not move")
  expect(removed).toEqual(["child"])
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
  ).rejects.toThrow(MODEL_LESS_PATTERN)
})

test("refuses a host without environment support before creating a worker", async () => {
  let created = false
  const api = setupApi({
    environment: undefined,
    create: () => {
      created = true
      return Promise.resolve({ id: "child" })
    },
  })
  await expect(spawnSession(api, spawnOptions)).rejects.toThrow("cannot isolate")
  expect(created).toBe(false)
})

test("refuses a host without move support before creating a worker", async () => {
  let created = false
  const api = setupApi({
    move: undefined,
    create: () => {
      created = true
      return Promise.resolve({ id: "child" })
    },
  })
  await expect(spawnSession(api, spawnOptions)).rejects.toThrow(
    "refused: host cannot move role children into their worktrees",
  )
  expect(created).toBe(false)
})

test("optional host capabilities keep their receiver when invoked", async () => {
  class ReceiverHost extends Fake {
    readonly calls: string[] = []
    interrupt(input: { sessionID: string }): Promise<undefined> {
      this.calls.push(`interrupt:${input.sessionID}`)
      return Promise.resolve(undefined)
    }
    synthetic(input: { sessionID: string }): Promise<undefined> {
      this.calls.push(`synthetic:${input.sessionID}`)
      return Promise.resolve(undefined)
    }
  }
  const api = new ReceiverHost()
  await finishRoleSession(api, "parent", "child")
  expect(api.calls).toEqual(["interrupt:child", "synthetic:parent"])
  expect(takeActivityWarnings(api, "parent")).toEqual([])
})

test("environment admission failure removes the child and its private scratch", async () => {
  let scratch = ""
  let removed = false
  const api = setupApi({
    get: () => Promise.resolve({ location: { directory: "/wt" } }),
    environment: (input: { variables: Record<string, string> }) => {
      scratch = input.variables.TMPDIR
      return Promise.reject(new Error("environment unavailable"))
    },
    remove: () => {
      removed = true
      return Promise.resolve()
    },
  })
  await expect(spawnSession(api, spawnOptions)).rejects.toThrow("environment unavailable")
  expect(removed).toBe(true)
  expect(scratch).not.toBe("")
  await expect(access(scratch)).rejects.toThrow()
})

describe("session-loss classification", () => {
  test("cyclic cause chains terminate without a stack overflow", () => {
    const self: Record<string, unknown> = { message: "boom" }
    self.cause = self
    const first: Record<string, unknown> = { message: "first" }
    const second: Record<string, unknown> = { message: "second", cause: first }
    first.cause = second
    expect(isSessionLostError(self)).toBe(false)
    expect(isSessionLostError(first)).toBe(false)
    const marked: Record<string, unknown> = { message: "outer" }
    marked.cause = { _tag: "SessionNotFoundError", cause: marked }
    expect(isSessionLostError(marked)).toBe(true)
  })

  test("a deeply nested acyclic marker is still found", () => {
    const depth = 10_000
    let error: unknown = new Error("Session.NotFoundError: deleted")
    for (let index = 0; index < depth; index++) error = { message: `wrap ${index}`, cause: error }
    expect(isSessionLostError(error)).toBe(true)
  })

  test("only sentences about the session itself are free-text session loss", () => {
    for (const message of [
      "Session not found: ses_1",
      "session ses_1 not found",
      "Session was not found",
      "session ses_1 was deleted",
      "Session no longer exists",
      "Session.NotFoundError: ses_1",
    ])
      expect(isSessionLostError(new Error(message))).toBe(true)
    expect(isSessionLostError({ _tag: "SessionNotFoundError" })).toBe(true)
    for (const value of [
      { message: "session.failed: Model not found: x/y" },
      new Error("Session ses_1: model x not found"),
      { status: 404, message: "session prompt failed: file not found" },
      new Error("session prompt failed: file does not exist"),
      new Error("Agent not found for session"),
      new Error("tool browser_open failed: upstream SessionNotFoundError for remote tab"),
      { name: "ToolError", message: "remote Session.NotFound while opening tab" },
      { _tag: "UpstreamSessionNotFoundError" },
      { code: "SessionNotFoundError: remote tab" },
    ])
      expect(isSessionLostError(value)).toBe(false)
  })

  test("a permanent 404 that merely mentions a session is a terminal turn failure", async () => {
    const api = new Fake()
    api.prompt = () =>
      Promise.reject({ status: 404, message: "session prompt failed: file not found" })
    const failure = await promptAndExtract(api, "s1", "do a thing", {
      retries: 3,
      backoffMs: 1,
    }).catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(SessionTurnError)
    expect(failure).not.toBeInstanceOf(SessionLostError)
    expect((failure as Error).message).toBe(
      "session.failed (HTTP 404): session prompt failed: file not found",
    )
  })
})

describe("host error diagnostics", () => {
  test("exhausted transient retries keep a tagged provider failure's status and message", async () => {
    const api = new Fake()
    api.prompt = () =>
      Promise.reject({ status: HTTP_STATUS.unavailable, message: "unavailable", body: "secret" })
    const failure = (await promptAndExtract(api, "s1", "do a thing", {
      retries: 1,
      backoffMs: 1,
    }).catch((error: unknown) => error)) as Error
    expect(failure.message).toBe(
      "session failed after 1 transient retries: session.failed (HTTP 503): unavailable",
    )
    expect(failure.message).not.toContain("[object Object]")
    expect(failure.message).not.toContain("secret")
  })

  test("activity warnings and interruption failures format tagged host objects", async () => {
    const api = {
      synthetic: () => Promise.reject({ type: "provider.overloaded", message: "busy" }),
      interrupt: () => Promise.reject({ status: HTTP_STATUS.unavailable, message: "down" }),
    } as unknown as SessionApi
    await roleMilestone(api, "parent", "started")
    expect(takeActivityWarnings(api, "parent")).toEqual(["provider.overloaded: busy"])
    await expect(finishRoleSession(api, "parent", "child")).rejects.toThrow(
      "cannot confirm interruption of role session child: session.failed (HTTP 503): down",
    )
  })
})

describe("prompt retry backoff", () => {
  test("doubles per retry and stops growing at the cap", () => {
    const backoffMs = 1000
    expect(promptBackoffMs(backoffMs, 1)).toBe(backoffMs)
    expect(promptBackoffMs(backoffMs, 2)).toBe(backoffMs * 2)
    const lastRetry = 10
    expect(promptBackoffMs(backoffMs, lastRetry)).toBe(MAX_PROMPT_BACKOFF_MS)
    const overflowingRetry = 40
    expect(promptBackoffMs(backoffMs, overflowingRetry)).toBe(MAX_PROMPT_BACKOFF_MS)
  })
})

test("a failed removal is reported alongside, never instead of, the setup error", async () => {
  const cleared: string[] = []
  const failure = (await spawnSession(
    setupApi({
      remove: () => Promise.reject(new Error("remove timed out")),
      clearEnvironment: ({ sessionID }: { sessionID: string }) => {
        cleared.push(sessionID)
        return Promise.resolve()
      },
    }),
    spawnOptions,
  ).catch((error: unknown) => error)) as AggregateError
  // The environment is still disposed after the removal failure.
  expect(cleared).toEqual(["child"])
  expect(failure).toBeInstanceOf(AggregateError)
  expect(failure.message).toContain("did not move to /wt")
  expect((failure.cause as Error).message).toContain("did not move to /wt")
  expect(failure.errors.map((error: Error) => error.message)).toEqual([
    "refused: role child child did not move to /wt",
    "remove timed out",
  ])
})

test("an environment disposal failure cannot mask the setup error", async () => {
  const failure = (await spawnSession(
    setupApi({ clearEnvironment: () => Promise.reject(new Error("clear failed")) }),
    spawnOptions,
  ).catch((error: unknown) => error)) as AggregateError
  expect(failure.message).toContain("did not move to /wt")
  expect(failure.errors.at(-1)).toMatchObject({ message: "clear failed" })
})

test("setup session loss stays detectable when removal also fails", async () => {
  const failure = await spawnSession(
    setupApi({
      get: (input: { sessionID: string }) =>
        input.sessionID === "child"
          ? Promise.reject(new Error("Session.NotFoundError: child deleted"))
          : Promise.resolve({}),
      remove: () => Promise.reject(new Error("remove timed out")),
    }),
    spawnOptions,
  ).catch((error: unknown) => error)
  expect(failure).toBeInstanceOf(AggregateError)
  expect(isSessionLostError(failure)).toBe(true)
})

test("a clean cleanup rethrows the setup session loss unchanged", async () => {
  const failure = await spawnSession(
    setupApi({
      get: (input: { sessionID: string }) =>
        input.sessionID === "child"
          ? Promise.reject(new Error("Session.NotFoundError: child deleted"))
          : Promise.resolve({}),
      remove: () => Promise.reject(new Error("Session.NotFoundError: already gone")),
    }),
    spawnOptions,
  ).catch((error: unknown) => error)
  expect(failure).toBeInstanceOf(SessionLostError)
  // The move step's host loss is wrapped once, by spawnSession, keeping the host diagnostic as cause.
  expect((failure as Error).message).toBe("role session child disappeared during setup")
  expect((failure as Error).cause).toMatchObject({
    message: "Session.NotFoundError: child deleted",
  })
})

const HEARTBEAT_LONG_INTERVAL_MS = 60_000
const HEARTBEAT_SLOW_UPDATE_MS = 40

test("starting only reports progress; milestones, renames and title reads wait for the first tick", async () => {
  const calls: string[] = []
  const progress: Record<string, unknown>[] = []
  const api = {
    get: () => {
      // A heartbeat that settles before its first rename must not read the title.
      calls.push("get")
      return Promise.resolve({ title: "Original" })
    },
    update: () => {
      calls.push("update")
      return Promise.resolve()
    },
    synthetic: () => {
      calls.push("synthetic")
      return Promise.resolve()
    },
  } as unknown as SessionApi
  const stop = startActivityHeartbeat(api, "main", "working", {
    intervalMs: HEARTBEAT_LONG_INTERVAL_MS,
    notify: true,
    progress: (update) => {
      progress.push(update)
      return Promise.resolve()
    },
  })
  await Bun.sleep(HEARTBEAT_QUEUE_MS)
  stop()
  await Bun.sleep(HEARTBEAT_QUEUE_MS)
  expect(progress).toEqual([{ status: "running", detail: "working" }])
  expect(calls).toEqual([])
})

test("an unreadable original title is never replaced by an unrestorable clock title", async () => {
  const titles: string[] = []
  const api = {
    get: () => Promise.reject(new Error("get failed")),
    update: (input: { title: string }) => {
      titles.push(input.title)
      return Promise.resolve()
    },
    synthetic: () => Promise.resolve(),
  } as unknown as SessionApi
  const stop = startActivityHeartbeat(api, "main", "working", {
    intervalMs: HEARTBEAT_INTERVAL_MS,
    notify: true,
  })
  await Bun.sleep(HEARTBEAT_QUEUE_MS)
  stop()
  await Bun.sleep(HEARTBEAT_QUEUE_MS)
  expect(titles).toEqual([])
})

test("the restore lands after a refresh that is still in flight when work settles", async () => {
  const applied: string[] = []
  let refreshStarted: () => void = noop
  const started = new Promise<void>((resolve) => {
    refreshStarted = resolve
  })
  let reads = 0
  const api = {
    get: () => {
      reads += 1
      return Promise.resolve({ title: "Original" })
    },
    update: async (input: { title: string }) => {
      if (input.title !== "Original") {
        refreshStarted()
        await Bun.sleep(HEARTBEAT_SLOW_UPDATE_MS)
      }
      applied.push(input.title)
    },
    synthetic: () => Promise.resolve(),
  } as unknown as SessionApi
  const stop = startActivityHeartbeat(api, "main", "working", {
    intervalMs: HEARTBEAT_INTERVAL_MS,
    notify: true,
  })
  await started
  stop()
  await Bun.sleep(HEARTBEAT_SLOW_UPDATE_MS * 2)
  expect(applied).toHaveLength(2)
  expect(applied[0]).toStartWith("Original ·")
  expect(applied.at(-1)).toBe("Original")
  // The refresh and its restore share one memoized title read.
  expect(reads).toBe(1)
})

test("session locations resolve from the string and struct forms only", () => {
  expect(sessionDirectoryOf("/wt")).toBe("/wt")
  expect(sessionDirectoryOf({ directory: "/wt" })).toBe("/wt")
  expect(sessionDirectoryOf({ directory: 1 })).toBeUndefined()
  expect(sessionDirectoryOf({})).toBeUndefined()
  expect(sessionDirectoryOf(null)).toBeUndefined()
  expect(sessionDirectoryOf(undefined)).toBeUndefined()
})

test("a session's checkout root is the Git top level above its location, and a non-Git location is refused", async () => {
  const scratch = await realpath(await mkdtemp(join(tmpdir(), "makina-session-root-")))
  try {
    const repo = join(scratch, "repo")
    const nested = join(repo, "packages", "app")
    const plain = join(scratch, "plain")
    await mkdir(nested, { recursive: true })
    await mkdir(plain)
    await initTestRepository(repo)
    const located = (directory: string) => ({
      get: () => Promise.resolve({ location: { directory } }),
    })
    expect(await sessionCheckoutRoot(located(nested) as never, "test-session")).toBe(repo)
    await expect(sessionCheckoutRoot(located(plain) as never, "test-session")).rejects.toThrow(
      `refused: ${plain} is not a git repository`,
    )
  } finally {
    await removeFixtures([scratch])
  }
})

test("a keep-alive whose session title cannot be read reports the failure instead of staying silent", async () => {
  const failures: string[] = []
  const api = {
    get: () => Promise.reject(new Error("session lookup refused")),
    update: () => Promise.resolve(),
    synthetic: () => Promise.resolve(),
  } as unknown as SessionApi
  const stop = startActivityHeartbeat(api, "main", "working", {
    intervalMs: HEARTBEAT_INTERVAL_MS,
    notify: true,
    onRefreshFailure: (message) => failures.push(message),
  })
  await Bun.sleep(HEARTBEAT_QUEUE_MS)
  stop()
  expect(failures).toEqual(["the session could not be read: session lookup refused"])
})

test("a keep-alive on a host without title updates reports that it cannot refresh the location", () => {
  const failures: string[] = []
  const api = {
    get: () => Promise.resolve({ title: "Original" }),
    synthetic: () => Promise.resolve(),
  } as unknown as SessionApi
  const stop = startActivityHeartbeat(api, "main", "working", {
    intervalMs: HEARTBEAT_INTERVAL_MS,
    notify: true,
    onRefreshFailure: (message) => failures.push(message),
  })
  stop()
  expect(failures).toEqual(["the host offers no session title update"])
})

test("each applied title refresh reports success so the keep-alive is observable", async () => {
  const refreshed: string[] = []
  const api = {
    get: () => Promise.resolve({ title: "Original" }),
    update: () => Promise.resolve(),
    synthetic: () => Promise.resolve(),
  } as unknown as SessionApi
  const stop = startActivityHeartbeat(api, "main", "working", {
    intervalMs: HEARTBEAT_INTERVAL_MS,
    notify: true,
    onRefreshed: () => refreshed.push("refreshed"),
  })
  await Bun.sleep(HEARTBEAT_QUEUE_MS)
  stop()
  await Bun.sleep(HEARTBEAT_QUEUE_MS)
  expect(refreshed.length).toBeGreaterThan(0)
})

class HungTurn extends Fake {
  interrupts = 0

  override wait(_input?: unknown, options?: { signal?: AbortSignal }): Promise<unknown> {
    return new Promise((_resolve, reject) => {
      options?.signal?.addEventListener("abort", () => reject(options.signal?.reason), {
        once: true,
      })
    })
  }

  interrupt(): Promise<void> {
    this.interrupts += 1
    return Promise.resolve()
  }
}

test("a prompt that outlives its turn limit is interrupted and fails terminally", async () => {
  const api = new HungTurn()
  const failure = await promptAndExtract(api, "s1", "loop forever", {
    retries: 3,
    backoffMs: 1,
    turnLimitMs: SHORT_TURN_TIMEOUT_MS,
  }).catch((error: unknown) => error)
  expect(failure).toBeInstanceOf(SessionTurnError)
  expect((failure as Error).message).toContain(`exceeded ${SHORT_TURN_TIMEOUT_MS} ms`)
  expect(api.interrupts).toBe(1)
})

test("a caller's own stop is not reported as a turn-limit expiry", async () => {
  const api = new HungTurn()
  const stop = new AbortController()
  const turn = promptAndExtract(api, "s1", "loop forever", {
    retries: 0,
    backoffMs: 1,
    signal: stop.signal,
  }).catch((error: unknown) => error)
  stop.abort()
  const failure = await turn
  expect(failure).not.toBeInstanceOf(SessionTurnError)
  expect((failure as Error).message).toContain("interrupted")
})

test("a failing environment clear still removes the role's private scratch", async () => {
  let scratch = ""
  const api = setupApi({
    get: () => Promise.resolve({ location: { directory: "/wt" } }),
    environment: (input: { variables: Record<string, string> }) => {
      scratch = input.variables.TMPDIR
      return Promise.reject(new Error("environment unavailable"))
    },
    clearEnvironment: () => Promise.reject(new Error("clear failed")),
    remove: () => Promise.resolve(),
  })
  await spawnSession(api, spawnOptions).catch(() => undefined)
  expect(scratch).not.toBe("")
  await expect(access(scratch)).rejects.toThrow()
})

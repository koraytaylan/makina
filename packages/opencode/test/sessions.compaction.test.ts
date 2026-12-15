import { expect, test } from "bun:test"
import { COMPACTED_REPORT_REQUEST, promptAndExtract } from "@makina/core/promptTurn.ts"
import type { TranscriptMessage, TurnOutcome } from "@makina/core/sessionShapes.ts"
import type { SessionApi } from "@makina/core/sessions.ts"
import { Fake } from "./fakeSessionApi.ts"

/** Recorded failure shape: compaction drops the user request but retains its final answer and idle. */
function compactedTurn(outcome: TurnOutcome = "succeeded") {
  const api: SessionApi = new Fake()
  const request: TranscriptMessage = { type: "user", id: "admitted", text: "repair integration" }
  const answer: TranscriptMessage = {
    type: "assistant",
    id: "final",
    finish: "stop",
    text: "verified repair report",
  }
  const idle: TranscriptMessage = {
    type: "idle",
    id: "idle",
    outcome,
    error: { type: "provider.invalid-request", message: "context rejected" },
  }
  const compacted: TranscriptMessage[] = [
    {
      type: "compaction",
      id: "summary",
      status: "completed",
      summary: "ACCEPT is not a verdict",
    } as TranscriptMessage,
    answer,
    idle,
  ]
  let admitted = false
  let prompts = 0
  api.prompt = () => {
    admitted = true
    prompts += 1
    return Promise.resolve({ id: request.id })
  }
  api.context = () => {
    let choice: TranscriptMessage[]
    if (admitted) {
      choice = compacted
    } else {
      choice = [{ type: "assistant", id: "old", text: "stale ACCEPT" }]
    }
    return Promise.resolve<readonly TranscriptMessage[]>(choice)
  }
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
    ).rejects.toThrow((outcome === "failed" && "context rejected") || "interrupted")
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
        { type: "user", id: input.id ?? "", text: input.text },
        {
          type: "assistant",
          id: "report",
          finish: "stop",
          text: report,
        },
        { type: "idle", id: "report-idle", outcome: "succeeded" as const },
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
  const { context } = h.api
  let reads = 0
  h.api.context = (input, options) => {
    reads += 1
    if (reads === 2) {
      return Promise.reject(new Error("context transport"))
    }
    return context(input, options)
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
    if (kind === "missing") {
      h.compacted.shift()
    }
    if (kind === "old") {
      const { context } = h.api
      let first = true
      h.api.context = (input, options) => {
        if (!first) {
          return context(input, options)
        }
        first = false
        const compacted = [h.compacted[0]]
        if (kind === "old") {
          compacted.push(h.answer)
        }
        return Promise.resolve(compacted)
      }
    }
    if (kind === "running") {
      h.compacted[0] = { type: "compaction", id: "running", status: "running" }
    }
    if (kind === "summary-only") {
      h.compacted.splice(1, 1)
    }
    if (kind === "tool-only") {
      h.compacted[1] = { ...h.answer, finish: "tool-calls" }
    }
    if (kind === "stale-answer") {
      const { context } = h.api
      let first = true
      h.api.context = (input, options) => {
        if (!first) {
          return context(input, options)
        }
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
    reads += 1
    if (reads === 1) {
      return Promise.reject(new Error("context transport failed"))
    }
    return context()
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

const INPUT_TOKENS = 100
const OUTPUT_TOKENS = 25

test("a compaction-hidden turn recovers its report immediately without burning retries and reports post-baseline usage", async () => {
  const h = compactedTurn()
  h.api.ownsCompactedTurn = undefined
  h.compacted[1] = {
    ...h.answer,
    tokens: {
      input: INPUT_TOKENS,
      output: OUTPUT_TOKENS,
      reasoning: 0,
      cacheRead: 0,
      cacheWrite: 0,
    },
  }
  const recovered: TranscriptMessage[] = [
    { type: "user", id: "recovery", text: COMPACTED_REPORT_REQUEST },
    { type: "assistant", id: "recovery-reply", finish: "stop", text: "recovered report" },
  ]
  const baseContext = h.api.context.bind(h.api)
  let stage = 0
  let recoveryCalls = 0
  let recoveryPrompt: string | undefined
  const basePrompt = h.api.prompt.bind(h.api)
  h.api.prompt = (input) => {
    stage += 1
    if (stage === 2) {
      recoveryCalls += 1
      recoveryPrompt = input.text
      return Promise.resolve({ id: "recovery" })
    }
    return basePrompt(input)
  }
  h.api.context = (input, options) => {
    if (stage >= 2) {
      return Promise.resolve([...h.compacted, ...recovered])
    }
    return baseContext(input, options)
  }
  let tokensSeen = 0
  const reply = await promptAndExtract(h.api, "architect", h.request.text, {
    retries: 3,
    backoffMs: 1,
    onUsage: (usage) => {
      tokensSeen += usage.input + usage.output
    },
  })
  expect(reply).toBe("recovered report")
  expect(recoveryPrompt).toBe(COMPACTED_REPORT_REQUEST)
  expect(recoveryCalls).toBe(1)
  expect(stage).toBe(2)
  expect(tokensSeen).toBe(INPUT_TOKENS + OUTPUT_TOKENS)
})

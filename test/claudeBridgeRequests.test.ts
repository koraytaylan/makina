import { afterEach, expect, test } from "bun:test"
import { type BridgeProducer, createBridgeQueue } from "../src/claude/bridgeQueue.ts"
import { type HostRequestPayload, isHostRequestPayload } from "../src/claude/bridgeRequests.ts"
import {
  MAX_DECISION_HEADER_CHARACTERS,
  MAX_DECISION_OPTION_CHARACTERS,
  MAX_DECISION_OPTIONS,
  MAX_DECISION_QUESTION_CHARACTERS,
  MAX_PLANNING_DECISIONS,
  MIN_DECISION_OPTIONS,
} from "../src/planningQuestion.ts"
import { closeQueues, created, queuedCount } from "./claudeBridgeQueueHarness.ts"

afterEach(closeQueues)

const QUESTION_SET_ID = "0f1e2d3c-4b5a-4968-8776-655443322110"
const QUESTION = {
  question: "Which storage should the cache use?",
  header: "Storage",
  options: ["SQLite", "Files"],
  recommended: 0,
}

function questionPayload(overrides: Record<string, unknown> = {}): unknown {
  return { kind: "question", id: QUESTION_SET_ID, questions: [QUESTION], ...overrides }
}

function withQuestion(overrides: Record<string, unknown>): unknown {
  return questionPayload({ questions: [{ ...QUESTION, ...overrides }] })
}

function openProducer(): BridgeProducer {
  const queue = createBridgeQueue()
  created.push(queue)
  return queue
}

test("a summary payload is exactly its kind and text, and the producer queues it", () => {
  expect(isHostRequestPayload({ kind: "summary", text: "done" })).toBe(true)
  expect(isHostRequestPayload({ kind: "summary" })).toBe(false)
  expect(isHostRequestPayload({ kind: "summary", text: 1 })).toBe(false)
  expect(isHostRequestPayload({ kind: "summary", text: "done", extra: true })).toBe(false)
  expect(openProducer().enqueue({ kind: "summary", text: "done" })).toMatchObject({ ok: true })
})

test("a question payload at every bound is accepted, and the producer queues it", () => {
  const widest = {
    question: "q".repeat(MAX_DECISION_QUESTION_CHARACTERS),
    header: "é".repeat(MAX_DECISION_HEADER_CHARACTERS),
    options: Array.from({ length: MAX_DECISION_OPTIONS }, (_, index) =>
      `${index}`.padEnd(MAX_DECISION_OPTION_CHARACTERS, "o"),
    ),
    recommended: MAX_DECISION_OPTIONS - 1,
  }
  const payload = questionPayload({
    questions: Array.from({ length: MAX_PLANNING_DECISIONS }, () => widest),
  })
  expect(isHostRequestPayload(payload)).toBe(true)
  expect(isHostRequestPayload(questionPayload())).toBe(true)
  expect(openProducer().enqueue(payload as HostRequestPayload)).toMatchObject({ ok: true })
})

test("a question payload with a missing, extra or malformed field, or past a bound, is refused and not queued", () => {
  const malformed = [
    { kind: "question", id: QUESTION_SET_ID },
    questionPayload({ extra: 1 }),
    questionPayload({ id: "not-a-uuid" }),
    questionPayload({ id: QUESTION_SET_ID.toUpperCase() }),
    questionPayload({ questions: [] }),
    questionPayload({
      questions: Array.from({ length: MAX_PLANNING_DECISIONS + 1 }, () => QUESTION),
    }),
    questionPayload({ questions: [{ ...QUESTION, extra: true }] }),
    withQuestion({ question: " " }),
    withQuestion({ question: "q".repeat(MAX_DECISION_QUESTION_CHARACTERS + 1) }),
    withQuestion({ header: "h".repeat(MAX_DECISION_HEADER_CHARACTERS + 1) }),
    withQuestion({ options: ["only"].slice(0, MIN_DECISION_OPTIONS - 1) }),
    withQuestion({ options: Array.from({ length: MAX_DECISION_OPTIONS + 1 }, (_, i) => `o${i}`) }),
    withQuestion({ options: ["a", "o".repeat(MAX_DECISION_OPTION_CHARACTERS + 1)] }),
    withQuestion({ options: ["a", 2] }),
    withQuestion({ recommended: 2 }),
    withQuestion({ recommended: -1 }),
    withQuestion({ recommended: 0.5 }),
  ]
  const queue = openProducer()
  for (const payload of malformed) {
    expect([payload, isHostRequestPayload(payload)]).toEqual([payload, false])
    expect(queue.enqueue(payload as HostRequestPayload)).toMatchObject({
      ok: false,
      reason: "invalid-arguments",
    })
  }
  expect(queuedCount()).toBe(0)
})

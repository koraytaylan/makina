import { expect, test } from "bun:test"
import { MAX_COMMAND_TEXT_CHARS } from "../src/claude/bridgeProtocol.ts"
import { PLAN_ANSWER_REQUEST, PLAN_CANCEL_REQUEST } from "../src/claude/bridgeRequests.ts"
import { applyRequest, MOD_HANDLER } from "../src/claude/modBridge.ts"
import {
  MAX_TYPED_ANSWER_CHARACTERS,
  RECOMMENDED_SUFFIX,
  UNDELIVERED_DECISIONS_TEXT,
} from "../src/claude/modQuestions.ts"
import { excerpt } from "../src/excerpt.ts"
import { MAX_PLANNING_ANSWER_CHARACTERS } from "../src/planningDirect.ts"
import { MAX_PLANNING_DECISIONS } from "../src/planningQuestion.ts"
import { CLOSED, type Json, pollResult } from "./claudeMcpHarness.ts"
import { delivered, deliveryHarness, LIVE_SIGNAL } from "./claudeModDeliveryHarness.ts"
import { run, scriptedPorts } from "./claudeModLoopHarness.ts"
import { answerDialog, DISMISSED } from "./claudeModUiHarness.ts"
import { POLL, SETTLE_MS } from "./claudeRoleLifecycleFixtures.ts"
import { pollUntil } from "./timing.ts"

const SET_ID = "0f1e2d3c-4b5a-4968-8776-655443322110"
const STORAGE = {
  question: "Where should sessions live?",
  header: "Storage",
  options: ["Memory", "Redis", "Postgres"],
  recommended: 1,
}
const SCOPE = {
  question: "Ship the admin page?",
  header: "Scope",
  options: ["Yes", "No"],
  recommended: 0,
}
const QUESTIONS = { kind: "question", id: SET_ID, questions: [STORAGE, SCOPE] }

/** The request that answers the set with these answers. */
function answerRequest(answers: readonly string[]): string {
  return `${PLAN_ANSWER_REQUEST} ${SET_ID} ${JSON.stringify(answers)}`
}

const CANCEL_REQUEST = `${PLAN_CANCEL_REQUEST} ${SET_ID}`

/** An engine that accepts every question-set request. */
const ACCEPTING = (args: string): Json | undefined => {
  if (args.startsWith("plan-")) {
    return { ok: true, text: "received" }
  }
  return undefined
}

/** An engine that refuses the question-set requests starting with `only` (all of them by default) with `reason`, and accepts the rest. */
function refusing(reason: string, only = "plan-"): (args: string) => Json | undefined {
  return (args) => {
    if (args.startsWith(only)) {
      return { ok: false, reason, message: `refused: ${reason}` }
    }
    return ACCEPTING(args)
  }
}

/** Waits until the detached asking sent `count` question-set requests, then lets any later step run. */
async function questionRequests(requests: readonly string[], count: number): Promise<string[]> {
  const sent = () => requests.filter((request) => request.startsWith("plan-"))
  await pollUntil(() => sent().length >= count, POLL)
  await new Promise((resolve) => setTimeout(resolve, SETTLE_MS))
  return sent()
}

test("a question set is acknowledged at once, asked in order with its header and the recommended option first, and answered with the options", async () => {
  const h = deliveryHarness({ command: ACCEPTING })
  const asked = answerDialog(h.$, [`Redis${RECOMMENDED_SUFFIX}`, "No"])
  expect(await applyRequest(h.$, delivered(QUESTIONS), LIVE_SIGNAL)).toEqual({
    handledBy: MOD_HANDLER,
    outcome: "asked",
  })
  expect(await questionRequests(h.requests, 1)).toEqual([answerRequest(["Redis", "No"])])
  expect(asked).toEqual([
    {
      question: STORAGE.question,
      header: "Storage",
      options: [`Redis${RECOMMENDED_SUFFIX}`, "Memory", "Postgres"],
    },
    { question: SCOPE.question, header: "Scope", options: [`Yes${RECOMMENDED_SUFFIX}`, "No"] },
  ])
  expect(h.logs).toEqual([])
  expect(h.prompts).toEqual([])
})

test("an answer typed under Other is sent printable and bounded", async () => {
  const h = deliveryHarness({ command: ACCEPTING })
  const typed = `  SQLite\u0007 ${"x".repeat(MAX_TYPED_ANSWER_CHARACTERS * 2)}  `
  answerDialog(h.$, [typed, `Yes${RECOMMENDED_SUFFIX}`])
  await applyRequest(h.$, delivered(QUESTIONS), LIVE_SIGNAL)
  const bounded = excerpt(
    `SQLite  ${"x".repeat(MAX_TYPED_ANSWER_CHARACTERS * 2)}`,
    MAX_TYPED_ANSWER_CHARACTERS,
  )
  expect(await questionRequests(h.requests, 1)).toEqual([answerRequest([bounded, "Yes"])])
})

test("a dismissed dialog asks nothing further and dismisses the set through plan-cancel, never picking an answer", async () => {
  const h = deliveryHarness({ command: ACCEPTING })
  const asked = answerDialog(h.$, [DISMISSED])
  await applyRequest(h.$, delivered(QUESTIONS), LIVE_SIGNAL)
  expect(await questionRequests(h.requests, 1)).toEqual([CANCEL_REQUEST])
  expect(asked).toHaveLength(1)
  expect(h.logs).toEqual([])
  expect(h.debugLogs).toEqual([
    "a planning decision was not answered: an unexpected error occurred",
  ])
})

test("a blank answer typed under Other dismisses the set", async () => {
  const h = deliveryHarness({ command: ACCEPTING })
  const asked = answerDialog(h.$, ["Memory", "   "])
  await applyRequest(h.$, delivered(QUESTIONS), LIVE_SIGNAL)
  expect(await questionRequests(h.requests, 1)).toEqual([CANCEL_REQUEST])
  expect(asked).toHaveLength(2)
})

test("a decision whose marked labels repeat is never asked, and the set is dismissed", async () => {
  const h = deliveryHarness({ command: ACCEPTING })
  const asked = answerDialog(h.$, [])
  const ambiguous = { ...SCOPE, options: ["Yes", `Yes${RECOMMENDED_SUFFIX}`], recommended: 0 }
  await applyRequest(h.$, delivered({ ...QUESTIONS, questions: [ambiguous] }), LIVE_SIGNAL)
  expect(await questionRequests(h.requests, 1)).toEqual([CANCEL_REQUEST])
  expect(asked).toEqual([])
})

test("an answer for a set the engine already settled is dropped quietly, with no dismissal and no transcript line", async () => {
  const h = deliveryHarness({ command: refusing("unknown-id") })
  answerDialog(h.$, [`Redis${RECOMMENDED_SUFFIX}`, "No"])
  await applyRequest(h.$, delivered(QUESTIONS), LIVE_SIGNAL)
  expect(await questionRequests(h.requests, 1)).toEqual([answerRequest(["Redis", "No"])])
  expect(h.logs).toEqual([])
  expect(h.debugLogs).toEqual(["a planning question request was not served: refused: unknown-id"])
})

test("answers the engine could not take dismiss the set instead, quietly once the dismissal lands", async () => {
  const h = deliveryHarness({ command: refusing("lane-full", PLAN_ANSWER_REQUEST) })
  answerDialog(h.$, [`Redis${RECOMMENDED_SUFFIX}`, "No"])
  await applyRequest(h.$, delivered(QUESTIONS), LIVE_SIGNAL)
  expect(await questionRequests(h.requests, 2)).toEqual([
    answerRequest(["Redis", "No"]),
    CANCEL_REQUEST,
  ])
  expect(h.logs).toEqual([])
})

test("decisions that reach the engine neither as answers nor as a dismissal are one transcript line", async () => {
  const h = deliveryHarness({ command: refusing("lane-full") })
  answerDialog(h.$, [DISMISSED])
  await applyRequest(h.$, delivered(QUESTIONS), LIVE_SIGNAL)
  expect(await questionRequests(h.requests, 1)).toEqual([CANCEL_REQUEST])
  expect(await pollUntil(() => h.logs.length > 0, POLL)).toBe(true)
  expect(h.logs).toEqual([UNDELIVERED_DECISIONS_TEXT])
})

test("a dismissal the engine already settled is quiet", async () => {
  const h = deliveryHarness({ command: refusing("unknown-id") })
  answerDialog(h.$, [DISMISSED])
  await applyRequest(h.$, delivered(QUESTIONS), LIVE_SIGNAL)
  expect(await questionRequests(h.requests, 1)).toEqual([CANCEL_REQUEST])
  expect(h.logs).toEqual([])
})

test("a redelivered question set is acknowledged again without asking anything again", async () => {
  const h = deliveryHarness({ command: ACCEPTING })
  const asked = answerDialog(h.$, [`Redis${RECOMMENDED_SUFFIX}`, "No"])
  const request = delivered(QUESTIONS, "req-question")
  const scripted = scriptedPorts({ polls: [pollResult([request]), pollResult([request]), CLOSED] })
  const ports = { ...scripted.ports, apply: () => applyRequest(h.$, request, LIVE_SIGNAL) }
  expect(await run(ports)).toBe("closed")
  expect(await questionRequests(h.requests, 1)).toEqual([answerRequest(["Redis", "No"])])
  expect(asked).toHaveLength(2)
  expect(scripted.log.replies.map((reply) => reply.id)).toEqual(["req-question"])
})

test("the longest answers of the largest set fit one mod request and the engine's answer bound", () => {
  const worst = Array.from({ length: MAX_PLANNING_DECISIONS }, () =>
    '"'.repeat(MAX_TYPED_ANSWER_CHARACTERS),
  )
  expect(answerRequest(worst).length).toBeLessThanOrEqual(MAX_COMMAND_TEXT_CHARS)
  expect(MAX_TYPED_ANSWER_CHARACTERS).toBeLessThanOrEqual(MAX_PLANNING_ANSWER_CHARACTERS)
})

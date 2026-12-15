import { afterEach, expect, test } from "bun:test"
import { errorMessage, isRefusal } from "@makina/core/errorMessage.ts"
import { registryKey } from "@makina/core/hostRegistry.ts"
import { MAX_PLANNING_ANSWER_CHARACTERS } from "@makina/core/planningDirect.ts"
import type { PlanningQuestion } from "@makina/core/planningQuestion.ts"
import { forEachSequentially } from "@makina/core/sequential.ts"
import { scratchDirectories } from "@makina/core/test/execution.ts"
import { within } from "@makina/core/test/timing.ts"
import {
  PLAN_ANSWER_REQUEST,
  PLAN_CANCEL_REQUEST,
  PLAN_QUESTION_ID_PATTERN,
} from "../src/bridgeRequests.ts"
import { MOD_REQUEST_COMMAND_NAME } from "../src/commandCatalog.ts"
import { runHostCommand } from "../src/commands.ts"
import { offered } from "../src/modQuestions.ts"
import { askThroughMod, PLAN_QUESTIONS_REGISTRY_NAME } from "../src/planQuestions.ts"
import { bind, type Harness, harness, unbindHarnessRuntime } from "./claudeSessionApiHarness.ts"

const scratch = scratchDirectories("claude-plan-questions-")

const QUESTIONS: readonly PlanningQuestion[] = [
  { question: "Which storage?", header: "Storage", options: ["SQLite", "Files"], recommended: 0 },
  { question: "Which API?", header: "API", options: ["REST", "RPC"], recommended: 1 },
]

/** Every controller a test opened, aborted after it so no question set outlives its test. */
const controllers: AbortController[] = []

afterEach(() => {
  for (const opened of controllers.splice(0)) {
    opened.abort()
  }
  unbindHarnessRuntime()
  const host = globalThis as typeof globalThis & Record<symbol, unknown>
  delete host[registryKey(PLAN_QUESTIONS_REGISTRY_NAME)]
})

function controller(): AbortController {
  const opened = new AbortController()
  controllers.push(opened)
  return opened
}

async function boundHarness(): Promise<Harness> {
  const h = await harness(scratch)
  bind(h)
  return h
}

/** The id of the question set the harness saw published last. */
function publishedId(h: Harness): string {
  const payload = h.published.at(-1)
  if (payload?.kind !== "question") {
    throw new Error("no question set was published")
  }
  return payload.id
}

function modRequest(args: string) {
  return runHostCommand({ projectDir: "/" }, MOD_REQUEST_COMMAND_NAME, args)
}

test("a question set is published once under a fresh id and settles with the mod's answers", async () => {
  const h = await boundHarness()
  const asked = askThroughMod(QUESTIONS, controller().signal)
  expect(h.published).toEqual([{ kind: "question", id: publishedId(h), questions: QUESTIONS }])
  expect(publishedId(h)).toMatch(PLAN_QUESTION_ID_PATTERN)
  const long = "a".repeat(MAX_PLANNING_ANSWER_CHARACTERS + 1)
  expect(
    await modRequest(
      `${PLAN_ANSWER_REQUEST} ${publishedId(h)} ${JSON.stringify(["SQLite", long])}`,
    ),
  ).toEqual({ ok: true, text: "The planning answers were received." })
  const answers = await within(asked, "the answers")
  expect(answers?.[0]).toBe("SQLite")
  expect(answers?.[1]).toContain("characters omitted")
  expect(answers?.[1]?.length).toBeLessThanOrEqual(MAX_PLANNING_ANSWER_CHARACTERS)
})

test("a dismissal settles the set as unanswered, and a late answer is refused by id without echoing it", async () => {
  const h = await boundHarness()
  const asked = askThroughMod(QUESTIONS, controller().signal)
  const id = publishedId(h)
  expect(await modRequest(`${PLAN_CANCEL_REQUEST} ${id}`)).toMatchObject({ ok: true })
  expect(await within(asked, "the dismissal")).toBeUndefined()
  const late = await modRequest(`${PLAN_ANSWER_REQUEST} ${id} ["SQLite","RPC"]`)
  expect(late).toEqual({
    ok: false,
    reason: "unknown-id",
    message: "no planning question set is waiting under that id",
  })
})

test("an abort settles the set as unanswered and frees the engine for the next set", async () => {
  const h = await boundHarness()
  const first = controller()
  const asked = askThroughMod(QUESTIONS, first.signal)
  const id = publishedId(h)
  first.abort()
  expect(await within(asked, "the abort")).toBeUndefined()
  expect(await modRequest(`${PLAN_CANCEL_REQUEST} ${id}`)).toMatchObject({ reason: "unknown-id" })
  const next = askThroughMod(QUESTIONS, controller().signal)
  expect(publishedId(h)).not.toBe(id)
  await modRequest(`${PLAN_CANCEL_REQUEST} ${publishedId(h)}`)
  expect(await within(next, "the next set")).toBeUndefined()
})

test("an already aborted planning asks nothing", async () => {
  const h = await boundHarness()
  const aborted = controller()
  aborted.abort()
  expect(await askThroughMod(QUESTIONS, aborted.signal)).toBeUndefined()
  expect(h.published).toEqual([])
})

test("a second set while one waits is refused, and nothing more is published", async () => {
  const h = await boundHarness()
  const waiting = askThroughMod(QUESTIONS, controller().signal)
  const second = await askThroughMod(QUESTIONS, controller().signal).then(
    () => "resolved",
    (error: unknown) => errorMessage(error),
  )
  expect(isRefusal(second)).toBe(true)
  expect(second).toContain("another planning question set is already waiting")
  expect(h.published).toHaveLength(1)
  await modRequest(`${PLAN_CANCEL_REQUEST} ${publishedId(h)}`)
  expect(await within(waiting, "the first set")).toBeUndefined()
})

test("answers that are not one nonblank string per question dismiss the set with a refusal", async () => {
  const h = await boundHarness()
  const malformed = ['["SQLite"]', '["SQLite", " "]', "not json", '{"0":"SQLite"}']
  await forEachSequentially(malformed, async (answers) => {
    const asked = askThroughMod(QUESTIONS, controller().signal)
    const refused = await modRequest(`${PLAN_ANSWER_REQUEST} ${publishedId(h)} ${answers}`)
    expect([answers, refused]).toEqual([
      answers,
      {
        ok: false,
        reason: "invalid-arguments",
        message: `the planning answers must be a JSON array of ${QUESTIONS.length} nonblank strings; the questions were dismissed`,
      },
    ])
    expect(await within(asked, "the dismissal")).toBeUndefined()
  })
})

test("a set that cannot be queued rejects, and leaves no set waiting", async () => {
  const failed = await askThroughMod(QUESTIONS, controller().signal).then(
    () => "resolved",
    (error: unknown) => errorMessage(error),
  )
  expect(failed).toContain("the Claude Code role runtime is not running")
  const h = await boundHarness()
  const asked = askThroughMod(QUESTIONS, controller().signal)
  expect(h.published).toHaveLength(1)
  await modRequest(`${PLAN_CANCEL_REQUEST} ${publishedId(h)}`)
  expect(await within(asked, "the set")).toBeUndefined()
})

test("offered avoids appending (Recommended) when an option already ends with (current)", () => {
  const { labels } = offered({
    question: "Re-run setup?",
    header: "Setup",
    options: ["Keep current settings (current)", "Reconfigure"],
    recommended: 0,
  })
  expect(labels).toEqual(["Keep current settings (current)", "Reconfigure"])
})

test("a malformed question request is refused as an unexpected mod request", async () => {
  const malformed = [PLAN_ANSWER_REQUEST, `${PLAN_CANCEL_REQUEST} id extra`, "plan-other id"]
  const results = await Promise.all(malformed.map((args) => modRequest(args)))
  for (const result of results) {
    expect(result).toMatchObject({ ok: false, reason: "invalid-arguments" })
  }
})

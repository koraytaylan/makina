import { expect, test } from "bun:test"
import { writeFile } from "node:fs/promises"
import { join } from "node:path"
import { loadCheckpoint } from "../src/checkpoint.ts"
import { PROVIDER_ID_KEY } from "../src/externalKeys.ts"
import { MAX_TAKEOVER_CORRECTIONS } from "../src/taskRetry.ts"
import { sh } from "./execution.ts"
import { PLAN_SLUG } from "./factoryE2eConflictHelpers.ts"
import {
  FACTORY_TEST_TIMEOUT_MS,
  MODELS_ALL,
  MODELS_REVIEWER_ONLY,
  REQUIRED_DELEGATE,
  registerFactoryE2eHooks,
} from "./factoryE2eFixtures.ts"
import { harness } from "./factoryE2eHarness.ts"
import { preflightStarted, recordedLookups } from "./factoryE2eRunHelpers.ts"
import {
  ACCEPT,
  checkoutOf,
  DEVELOP,
  devWork,
  LEGACY_REVIEWER_ITERATIONS,
  verdictReply,
} from "./factoryE2eScripts.ts"

registerFactoryE2eHooks()

test("admission looks up each distinct role model once under the run signal, before the preflight refusal", async () => {
  // A witness without a Feasibility row passes the cheap structural checks but refuses in preflight.
  const { lookups, signals, options } = recordedLookups(MODELS_REVIEWER_ONLY)
  const run = new AbortController()
  const h = await harness(
    "model-lookups-once",
    "true",
    { develop: DEVELOP, review: ACCEPT, integration: ACCEPT },
    {
      ...options,
      signal: run.signal,
      editPlan: (plan) => {
        plan.preflightChecks = [{ name: "budget", command: "test 24 -ge 31" }]
      },
    },
  )
  const report = await h.run()
  expect(report).toStartWith("refused: ARCHITECTURE.md ## Feasibility must cover task")
  expect(preflightStarted(h.api)).toBe(true)
  // Admission resolved the models first; the readiness preflight did not look them up again.
  expect(lookups.toSorted((left, right) => left.localeCompare(right))).toEqual([
    "test/parent-model#high",
    "test/rev-model",
  ])
  expect(signals).toEqual(lookups.map(() => run.signal))
  expect(h.api.created).toEqual([])
})

test("a structural refusal precedes every model lookup and the preflight", async () => {
  const { lookups, options } = recordedLookups(MODELS_REVIEWER_ONLY)
  const h = await harness(
    "structural-before-models",
    "true",
    { develop: DEVELOP, review: ACCEPT, integration: ACCEPT },
    options,
  )
  await writeFile(join(h.root, "untracked.txt"), "dirty\n")
  const report = await h.run()
  expect(report).toStartWith("refused: the working tree is not clean")
  expect(lookups).toEqual([])
  expect(preflightStarted(h.api)).toBe(false)
  expect(h.api.created).toEqual([])
})

test("task orchestrators use their configured model alongside other role overrides", async () => {
  const h = await harness(
    "task-architect",
    "true",
    {
      orchestrate: ({ prompt, ordinal }) => {
        let choice10: string
        if (ordinal === 1) {
          choice10 = "architect"
        } else {
          choice10 = REQUIRED_DELEGATE.exec(prompt)?.[1] ?? "developer"
        }
        return JSON.stringify({
          role: choice10,
          instructions: "Keep the math functions stateless and prove the result.",
        })
      },
      architect: () => "No shared state is needed.",
      develop: DEVELOP,
      review: ACCEPT,
      integration: ACCEPT,
    },
    { configText: MODELS_ALL },
  )
  expect(await h.run()).toStartWith("completed:")
  const orchestrators = h.api.created.filter((entry) =>
    String(entry.title).startsWith("Task orchestrator:"),
  )
  expect(orchestrators).toHaveLength(2)
  const modelIs = (entry: { model?: unknown }, id: string): boolean =>
    JSON.stringify(entry.model) === JSON.stringify({ [PROVIDER_ID_KEY]: "test", id })
  expect(orchestrators.every((entry) => modelIs(entry, "orchestrator-model"))).toBe(true)
  const consultants = h.api.created.filter((entry) =>
    String(entry.title).startsWith("Architect: 01"),
  )
  expect(consultants).toHaveLength(2)
  expect(consultants.every((entry) => entry.parentID !== "fake-parent")).toBe(true)
  expect(consultants.every((entry) => modelIs(entry, "arch-model"))).toBe(true)
  expect(
    h.api.prompts.filter(
      (text) =>
        text.startsWith("You are the task orchestrator") && text.includes("Architect guidance:"),
    ).length,
  ).toBeGreaterThan(0)
  const state = await Bun.file(
    join(h.root, ".makina/factory/0001-add-math-module/state.json"),
  ).json()
  expect(state.tasks["add-math-functions"].orchestratorSessionID).toBe("child-1")
  expect(h.api.interrupted).toHaveLength(h.api.created.length)
})

test("an invalid task delegation fails its task and blocks dependents without spawning workers", async () => {
  const h = await harness("invalid-delegation", "true", {
    orchestrate: () => '{"role":"reviewer","instructions":"Skip development."}',
    develop: DEVELOP,
    review: ACCEPT,
    integration: ACCEPT,
  })
  expect(await h.run()).toContain("task(s) add-negate-function were blocked")
  expect(h.api.created.map((entry) => String(entry.title).split(" · ")[0])).toEqual([
    "Task orchestrator: 0101-add-math-functions",
  ])
  expect(h.api.titles.at(-1)?.title).toBe(
    "Task orchestrator: 0101-add-math-functions — failed · test/parent-model#high",
  )
  expect(h.api.interrupted).toEqual(["child-1"])
  expect(
    h.api.activity.some(
      (entry) =>
        entry.sessionID === "fake-parent" &&
        String(entry.text).includes(
          "orchestrator ended before its task reached a verified terminal state",
        ),
    ),
  ).toBe(true)
})

test("an architect takeover cannot approve itself even when gates pass", async () => {
  const h = await harness("edit-without-acceptance", "true", {
    develop: DEVELOP,
    review: () => verdictReply("REJECT", [{ title: "proof incomplete", severity: "major" }]),
    takeover: async ({ prompt, ordinal }) => {
      await writeFile(join(checkoutOf(prompt), `attempt-${ordinal}`), "gates pass\n")
      return "Fixed; gates pass."
    },
    integration: ACCEPT,
  })
  const report = await h.run()
  expect(report).toStartWith("failed:")
  expect(h.logs.some((entry) => entry.includes("Architect takeover failed at review"))).toBe(true)
  expect(
    h.api.created.filter((entry) => String(entry.title).startsWith("Reviewer:")).length,
  ).toBeGreaterThan(LEGACY_REVIEWER_ITERATIONS)
  expect(h.api.promptsOf("fake-parent")).toEqual([])
  expect((await sh(h.root, "git branch --list 'plan/*'")).output).toContain(
    "plan/0001-add-math-module",
  )
})

test(
  "an architect takeover rejected with major findings is corrected and re-reviewed",
  async () => {
    const h = await harness("takeover-minor-correction", "true", {
      develop: DEVELOP,
      review: ({ ordinal }) => {
        if (ordinal > 2) {
          return verdictReply("ACCEPT")
        }
        return verdictReply("REJECT", [
          { title: "module contract misstates the error", severity: "major" },
        ])
      },
      takeover: ({ prompt }) => devWork(prompt),
      integration: ACCEPT,
    })
    h.config.developerRetries = 0
    expect(await h.run()).toStartWith("completed:")
    const tasks = Object.values((await loadCheckpoint(h.root, PLAN_SLUG))?.tasks ?? {})
    expect(tasks.every((task) => task.stage === "done")).toBe(true)
    const corrections = tasks.map((task) => task.architectCorrections ?? 0)
    expect(corrections.reduce((sum, count) => sum + count, 0)).toBeGreaterThan(0)
    expect(Math.max(...corrections)).toBeLessThanOrEqual(MAX_TAKEOVER_CORRECTIONS)
    expect(h.logs.some((entry) => entry.includes("Architect takeover failed"))).toBe(false)
  },
  FACTORY_TEST_TIMEOUT_MS,
)

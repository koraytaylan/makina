import { expect, test } from "bun:test"
import { writeFile } from "node:fs/promises"
import { join } from "node:path"
import { loadCheckpoint } from "@makina/core/checkpoint.ts"
import { loadFactoryConfig } from "@makina/core/config.ts"
import { gateSlot, gateSlots } from "@makina/core/gateSlots.ts"
import { MAX_TAKEOVER_CORRECTIONS } from "@makina/core/taskRetry.ts"
import { sh } from "@makina/core/test/execution.ts"
import { PLAN_SLUG } from "./factoryE2eConflictHelpers.ts"
import {
  FACTORY_TEST_TIMEOUT_MS,
  MODELS_REVIEWER_ONLY,
  PLAN_RECORD_PATH,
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

/** Check the pool at a point when this run has no gate executing. */
async function oneGateFillsPool(): Promise<boolean> {
  const release = await gateSlot()
  try {
    return gateSlots().saturated()
  } finally {
    release()
  }
}

test("admission and the background run hold their gate limit through unrelated settings reads and release it on settlement", async () => {
  const observed: boolean[] = []
  const h = await harness(
    "gate-limit",
    "true",
    {
      develop: async (input) => {
        await loadFactoryConfig(h.root)
        observed.push(await oneGateFillsPool())
        return DEVELOP(input)
      },
      review: ACCEPT,
    },
    {
      modelExists: async () => {
        observed.push(await oneGateFillsPool())
        return true
      },
    },
  )
  h.config.gateSlots = 1
  expect(await h.run()).toStartWith("completed:")
  expect(observed).toEqual([true, true])
  expect(await oneGateFillsPool()).toBe(false)
})

test("admission looks up each distinct role model once under the run signal, before the preflight refusal", async () => {
  // A witness without a Feasibility row passes the cheap structural checks but refuses in preflight.
  const { lookups, signals, options } = recordedLookups(MODELS_REVIEWER_ONLY)
  const run = new AbortController()
  const h = await harness(
    "model-lookups-once",
    "true",
    { develop: DEVELOP, review: ACCEPT },
    {
      ...options,
      signal: run.signal,
      editPlan: (plan) => {
        plan.preflightChecks = [{ name: "budget", command: "test 24 -ge 31" }]
      },
    },
  )
  h.config.gateSlots = 1
  const report = await h.run()
  expect(report).toStartWith("refused: ARCHITECTURE.md ## Feasibility must cover task")
  expect(await oneGateFillsPool()).toBe(false)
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
    { develop: DEVELOP, review: ACCEPT },
    options,
  )
  await writeFile(join(h.root, PLAN_RECORD_PATH, "untracked.md"), "dirty\n")
  const report = await h.run()
  expect(report).toStartWith("refused: the plan records under docs/plans have uncommitted changes")
  expect(lookups).toEqual([])
  expect(preflightStarted(h.api)).toBe(false)
  expect(h.api.created).toEqual([])
})

test("an architect takeover cannot approve itself even when gates pass", async () => {
  const h = await harness("edit-without-acceptance", "true", {
    develop: DEVELOP,
    review: () => verdictReply("REJECT", [{ title: "proof incomplete", severity: "major" }]),
    takeover: async ({ prompt, ordinal }) => {
      await writeFile(join(checkoutOf(prompt), `attempt-${ordinal}`), "gates pass\n")
      return "Fixed; gates pass."
    },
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

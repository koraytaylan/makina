import { afterAll, beforeAll, expect, test } from "bun:test"
import { join } from "node:path"
import { loadCheckpoint } from "@makina/core/checkpoint.ts"
import { noop } from "@makina/core/noop.ts"
import { runTokens } from "@makina/core/runTokens.ts"
import { removeFixtures } from "@makina/core/test/execution.ts"
import {
  emptyTokens,
  sumTokens,
  type TokenStages,
  type TokenTotals,
  totalTokens,
} from "@makina/core/tokenUsage.ts"
import { E2E_TURN_TOTAL } from "./factoryE2eFakeSession.ts"
import {
  EXPECTED_SESSION_OPERATIONS,
  FACTORY_TEST_TIMEOUT_MS,
  GATE_COUNT_ANNOUNCEMENT,
  RUN_LOG,
  registerFactoryE2eHooks,
  roots,
} from "./factoryE2eFixtures.ts"
import { harness } from "./factoryE2eHarness.ts"
import { ACCEPT, DEVELOP } from "./factoryE2eScripts.ts"

registerFactoryE2eHooks()

/** One plain two-task run, its report and when it started: every test below reads the same run. */
interface HappyRun extends Awaited<ReturnType<typeof harness>> {
  report: string
  before: number
}

/**
 * The run the tests below share, since each full factory run is seconds of real Git work and these tests only read
 * it. Its fixture is kept from the per-test cleanup until every test of the file has read it.
 */
let happyRun: Promise<HappyRun>
let happyRoots: string[] = []

beforeAll(() => {
  happyRun = (async () => {
    const h = await harness(
      "happy-path",
      "bun run checks/verify-mathmod.ts",
      {
        develop: DEVELOP,
        review: ACCEPT,
      },
      { secondTask: true },
    )
    happyRoots = roots.splice(0)
    const before = Date.now()
    const report = await h.run()
    return Object.assign(h, { report, before })
  })()
})

afterAll(async () => {
  await happyRun.catch(noop)
  await removeFixtures(happyRoots)
})

/** Tokens a tally reports, zero while absent. */
function spent(tokens: TokenTotals | undefined): number {
  return totalTokens(tokens ?? emptyTokens())
}

/** Tokens its stages report together, zero while absent. */
function spentByStages(stages: TokenStages | undefined): number {
  return spent(sumTokens(Object.values(stages ?? {})))
}

test(
  "happy path: tasks pass gates and land with valid statuses",
  async () => {
    const h = await happyRun
    const { report } = h
    expect(report).toStartWith("completed: plan 0001-add-math-module — 2/2 task(s) landed")
    expect(report).toContain("final plan gates passed")
    expect(report).toContain("Run timing")
    expect(report).toContain("role turns")
    expect(report).toContain("checkout scans")
    expect(report).toContain("gate slot wait")
    const taskOne = await Bun.file(
      join(h.root, "docs/plans/0001-add-math-module/tasks/0101-add-math-functions.md"),
    ).text()
    const taskTwo = await Bun.file(
      join(h.root, "docs/plans/0001-add-math-module/tasks/0102-add-negate-function.md"),
    ).text()
    expect(taskOne).toContain("status: done")
    expect(taskTwo).toContain("status: done")
    const board = await Bun.file(join(h.root, "docs/plans/STATUS.md")).text()
    expect(board).toContain("✅ Complete")
    expect(board).toContain("| 2/2 |")
    const activity = h.api.activity.map((entry) => String(entry.description))
    expect(activity).toContainEqual(expect.stringContaining("validating the plan, saved baseline"))
    const models = activity.filter((entry) => entry.includes("Models: developer"))
    expect(models).toHaveLength(1)
    expect(models[0]).toContain("Plan totals (tasks 2, dependency waves 2, task checks")
    expect(models[0]).toContain("integration checks")
    expect(models[0]).toContain("whole-checkout inputs")
    expect(models[0]).toContain("intermediate sweeps up to 0")
    expect(models[0]).toContain("task concurrency")
    expect(models[0]).toContain("gate slots")
    expect(models[0]).toContain("in-place corrections")
    expect(models[0]).toContain("automatic fixes 0")
    // Every role is pinned before dispatch, so no role is announced as unresolved.
    expect(models[0]).not.toContain("inherited")
    expect(activity).toContainEqual(
      expect.stringContaining("all runnable tasks are landed; starting the final plan gates"),
    )
    // The packet proofs and configured task gate have passed. The plan check runs at the end.
    expect(activity.filter((entry) => GATE_COUNT_ANNOUNCEMENT.test(entry))).toEqual([
      "Final plan gates: running 1 approved gates on the combined plan tree before landing.",
    ])
    expect(activity).toContainEqual(expect.stringContaining("Final plan gates passed: 1/1"))
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "records each task's time and token spend and the integration roles' spend",
  async () => {
    const h = await happyRun
    const { before } = h
    const checkpoint = await loadCheckpoint(h.root, "0001-add-math-module")
    const tasks = Object.values(checkpoint?.tasks ?? {})
    expect(tasks).toHaveLength(2)
    for (const task of tasks) {
      expect(task.startedAt).toBeGreaterThanOrEqual(before)
      expect(task.finishedAt).toBeGreaterThanOrEqual(task.startedAt ?? Number.POSITIVE_INFINITY)
      // Developer and reviewer turns each report whole multiples of the fake usage.
      expect(totalTokens(task.tokens ?? emptyTokens()) % E2E_TURN_TOTAL).toBe(0)
      expect(totalTokens(task.tokens ?? emptyTokens())).toBeGreaterThan(0)
      // The stages split the same spend: nothing is counted twice or lost.
      expect(spentByStages(task.tokenStages)).toBe(spent(task.tokens))
      expect(Object.keys(task.tokenStages ?? {})).toContain("reviewer")
    }
    // The final plan gates run no role, so the run's spend is exactly its tasks' spend.
    const taskTotal = tasks.reduce((sum, task) => sum + spent(task.tokens), 0)
    expect(totalTokens(runTokens(checkpoint ?? { tasks: {} }) ?? emptyTokens())).toBe(taskTotal)
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "default roles inherit the selected model and are parented on the main chat, which is never prompted",
  async () => {
    const h = await happyRun
    expect(h.api.created).toHaveLength(EXPECTED_SESSION_OPERATIONS)
    expect(
      h.api.created
        .filter((entry) => entry.parentID === "fake-parent")
        .map((entry) => String(entry.title).split(" · ")[0]),
    ).toEqual([
      "Developer: 0101-add-math-functions",
      "Reviewer: 0101-add-math-functions",
      "Developer: 0102-add-negate-function",
      "Reviewer: 0102-add-negate-function",
    ])
    expect(
      h.api.created
        .filter((entry) => String(entry.title).startsWith("Developer:"))
        .map((entry) => entry.parentID),
    ).toEqual(["fake-parent", "fake-parent"])
    expect(
      h.api.created.every(
        (entry) => JSON.stringify(entry.model) === JSON.stringify(h.api.parentModel),
      ),
    ).toBe(true)
    expect(h.api.promptsOf("fake-parent")).toEqual([])
    expect(h.api.activity.every((entry) => entry.resume === false)).toBe(true)
    expect(
      h.api.activity.some((entry) => String(entry.text).includes("Task add-math-functions done:")),
    ).toBe(true)
    expect(
      h.api.prompts.filter((text) => text.startsWith("You are the factory developer")),
    ).toHaveLength(2)
    expect(
      h.api.prompts.filter((text) => text.startsWith("You are the factory reviewer")),
    ).toHaveLength(2)
    expect(h.api.maxInFlight).toBe(1)
    expect(h.logs).toContain(
      `${RUN_LOG}task add-math-functions: developing in a developer subagent on test/parent-model#high — Add math functions to mathmod`,
    )
    expect(
      h.logs.some((line) =>
        line.startsWith("Factory 0001-add-math-module: 2/2 landed — add-negate-function landed"),
      ),
    ).toBe(true)
  },
  FACTORY_TEST_TIMEOUT_MS,
)

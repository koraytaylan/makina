import { expect, test } from "bun:test"
import { join } from "node:path"
import { loadCheckpoint } from "../src/checkpoint.ts"
import { runTokens } from "../src/runTokens.ts"
import {
  emptyTokens,
  sumTokens,
  type TokenStages,
  type TokenTotals,
  totalTokens,
} from "../src/tokenUsage.ts"
import { E2E_TURN_TOTAL } from "./factoryE2eFakeSession.ts"
import {
  EXPECTED_SESSION_OPERATIONS,
  FACTORY_TEST_TIMEOUT_MS,
  GATE_COUNT_ANNOUNCEMENT,
  RUN_LOG,
  registerFactoryE2eHooks,
} from "./factoryE2eFixtures.ts"
import { harness } from "./factoryE2eHarness.ts"
import { ACCEPT, DEVELOP } from "./factoryE2eScripts.ts"

registerFactoryE2eHooks()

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
    const h = await harness("happy-artifacts", "bun run checks/verify-mathmod.ts", {
      develop: DEVELOP,
      review: ACCEPT,
      integration: ACCEPT,
    })
    const report = await h.run()
    expect(report).toStartWith("completed: plan 0001-add-math-module — 2/2 task(s) landed")
    expect(report).toContain("integration review closed after 1 round(s)")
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
    const models = activity.filter((entry) => entry.includes("Models: orchestrator"))
    expect(models).toHaveLength(1)
    // Every role is pinned before dispatch, so no role is announced as unresolved.
    expect(models[0]).not.toContain("inherited")
    expect(activity).toContainEqual(
      expect.stringContaining("all runnable tasks are landed; starting host-owned integration"),
    )
    // The configured gate, the plan's integration check and both packet proofs,
    // announced once per round rather than again by the phase change.
    expect(activity.filter((entry) => GATE_COUNT_ANNOUNCEMENT.test(entry))).toEqual([
      expect.stringContaining("Integration round 1: running 4 approved gates"),
    ])
    expect(activity).toContainEqual(expect.stringContaining("Integration gates passed: 4/4"))
    expect(activity).toContainEqual(
      expect.stringContaining("starting an independent complete review"),
    )
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "records each task's time and token spend and the integration roles' spend",
  async () => {
    const h = await harness("metrics", "bun run checks/verify-mathmod.ts", {
      develop: DEVELOP,
      review: ACCEPT,
      integration: ACCEPT,
    })
    const before = Date.now()
    await h.run()
    const checkpoint = await loadCheckpoint(h.root, "0001-add-math-module")
    const tasks = Object.values(checkpoint?.tasks ?? {})
    expect(tasks).toHaveLength(2)
    for (const task of tasks) {
      expect(task.startedAt).toBeGreaterThanOrEqual(before)
      expect(task.finishedAt).toBeGreaterThanOrEqual(task.startedAt ?? Number.POSITIVE_INFINITY)
      // Developer, reviewer and coordinator turns each report whole multiples of the fake usage.
      expect(totalTokens(task.tokens ?? emptyTokens()) % E2E_TURN_TOTAL).toBe(0)
      expect(totalTokens(task.tokens ?? emptyTokens())).toBeGreaterThan(0)
      // The stages split the same spend: nothing is counted twice or lost.
      expect(spentByStages(task.tokenStages)).toBe(spent(task.tokens))
      expect(Object.keys(task.tokenStages ?? {})).toContain("reviewer")
    }
    expect(spentByStages(checkpoint?.integrationTokenStages)).toBe(
      spent(checkpoint?.integrationTokens),
    )
    expect(Object.keys(checkpoint?.integrationTokenStages ?? {})).toEqual(["integration-review"])
    expect(totalTokens(checkpoint?.integrationTokens ?? emptyTokens())).toBeGreaterThan(0)
    let choice6: TokenTotals | undefined
    if (checkpoint) {
      choice6 = runTokens(checkpoint)
    } else {
      choice6 = undefined
    }
    const run = choice6
    let choice7: number
    if (run) {
      choice7 = totalTokens(run)
    } else {
      choice7 = 0
    }
    expect(choice7).toBeGreaterThan(totalTokens(checkpoint?.integrationTokens ?? emptyTokens()))
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "default roles inherit the selected model while the main chat only orchestrates",
  async () => {
    const h = await harness("happy-conversation", "bun run checks/verify-mathmod.ts", {
      develop: DEVELOP,
      review: ACCEPT,
      integration: ACCEPT,
    })
    await h.run()
    expect(h.api.created).toHaveLength(EXPECTED_SESSION_OPERATIONS)
    expect(
      h.api.created
        .filter((entry) => entry.parentID === "fake-parent")
        .map((entry) => String(entry.title).split(" · ")[0]),
    ).toEqual([
      "Task orchestrator: 0101-add-math-functions",
      "Task orchestrator: 0102-add-negate-function",
      "Reviewer: integration review — round 1",
    ])
    expect(
      h.api.created
        .filter((entry) => String(entry.title).startsWith("Developer:"))
        .map((entry) => entry.parentID),
    ).toEqual(["child-1", "child-4"])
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

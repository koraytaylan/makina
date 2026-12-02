import { afterEach, describe, expect, mock, test } from "bun:test"
import { utimes, writeFile } from "node:fs/promises"
import { join } from "node:path"
import process from "node:process"
import { loadDashboardPlans } from "../src/dashboard.ts"
import { runElapsedMs, taskElapsedMs } from "../src/dashboardRun.ts"
import { runTokenStages, runTokens } from "../src/runTokens.ts"
import { emptyTokens, sumTokens, type TokenTotals } from "../src/tokenUsage.ts"
import {
  DEAD_PID,
  editRunCheckpoint,
  STALE_LOCK_TIME,
  useDashboardFixtures,
  withDashboardState,
} from "./dashboardFixtures.ts"
import { scratchDirectories } from "./execution.ts"

const scratch = scratchDirectories("makina-dashboard-")

afterEach(() => {
  mock.restore()
})

test("judges liveness by the lock owner alone, never by the invoking chat's activity", () =>
  withDashboardState(scratch, "fixture", async ({ root, stateBase }) => {
    const runDir = await useDashboardFixtures(root, stateBase)
    const lock = join(runDir, "run.lock")
    await writeFile(lock, JSON.stringify({ pid: DEAD_PID }))
    await utimes(lock, STALE_LOCK_TIME, STALE_LOCK_TIME)
    expect((await loadDashboardPlans(root))[1]?.execution).toBe("interrupted")

    await writeFile(lock, JSON.stringify({ pid: process.pid }))
    await utimes(lock, STALE_LOCK_TIME, STALE_LOCK_TIME)
    expect((await loadDashboardPlans(root))[1]?.execution).toBe("running")
  }))

const TASK_START_MS = 1_000_000
const TASK_SPAN_MS = 90_000
const SMALL_SPAN_MS = 5
const RUN_START_MS = 900_000
const LAST_SAVE_MS = 2_000_000
const TASK_TOKENS: TokenTotals = {
  input: 100,
  output: 20,
  reasoning: 0,
  cacheRead: 0,
  cacheWrite: 0,
}
const INTEGRATION_TOKENS: TokenTotals = { ...emptyTokens(), output: 7 }

test("projects task and run time and token spend from the checkpoint", () =>
  withDashboardState(scratch, "fixture", async ({ root, stateBase }) => {
    const runDir = await useDashboardFixtures(root, stateBase)
    const lock = join(runDir, "run.lock")
    await writeFile(lock, JSON.stringify({ pid: DEAD_PID }))
    await utimes(lock, STALE_LOCK_TIME, STALE_LOCK_TIME)
    await editRunCheckpoint(runDir, (checkpoint) => {
      checkpoint.startedAt = RUN_START_MS
      checkpoint.updatedAt = LAST_SAVE_MS
      checkpoint.integrationTokens = INTEGRATION_TOKENS
      checkpoint.integrationTokenStages = { "integration-review": INTEGRATION_TOKENS }
      Object.assign(checkpoint.tasks.widget, {
        startedAt: TASK_START_MS,
        tokens: TASK_TOKENS,
        tokenStages: { developer: TASK_TOKENS },
      })
    })
    const [, plan] = await loadDashboardPlans(root)
    expect(plan?.execution).toBe("interrupted")
    // A run that is not live is timed to its last save, never to the reader's clock.
    expect(plan?.elapsedMs).toBe(LAST_SAVE_MS - RUN_START_MS)
    expect(plan?.tasks[0]).toMatchObject({
      elapsedMs: LAST_SAVE_MS - TASK_START_MS,
      tokens: TASK_TOKENS,
    })
    expect(plan?.tokens).toEqual({
      ...TASK_TOKENS,
      output: TASK_TOKENS.output + INTEGRATION_TOKENS.output,
    })
    expect(plan?.tokenStages).toEqual({
      developer: TASK_TOKENS,
      "integration-review": INTEGRATION_TOKENS,
    })
  }))

test("times a live run to the reader's clock and omits spend nobody reported", () =>
  withDashboardState(scratch, "fixture", async ({ root, stateBase }) => {
    const runDir = await useDashboardFixtures(root, stateBase)
    const before = Date.now()
    await editRunCheckpoint(runDir, (checkpoint) => {
      checkpoint.startedAt = before - TASK_SPAN_MS
      Object.assign(checkpoint.tasks.widget, { startedAt: before - TASK_SPAN_MS })
    })
    const [, plan] = await loadDashboardPlans(root)
    expect(plan?.execution).toBe("running")
    expect(plan?.elapsedMs).toBeGreaterThanOrEqual(TASK_SPAN_MS)
    expect(plan?.tasks[0]?.elapsedMs).toBeGreaterThanOrEqual(TASK_SPAN_MS)
    expect(plan?.tokens).toBeUndefined()
    expect(plan?.tokenStages).toBeUndefined()
    expect(plan?.tasks[0]?.tokens).toBeUndefined()
  }))

const base = {
  transientRetries: 0,
  gateAttempts: 0,
  reviewAttempts: 0,
  mergeAttempts: 0,
  worktree: "",
  branch: "",
}

describe("task timing", () => {
  test("a settled task is timed from start to finish; an unsettled one to the clock end", () => {
    const state = { ...base, startedAt: TASK_START_MS }
    expect(
      taskElapsedMs(
        { ...state, stage: "done", finishedAt: TASK_START_MS + TASK_SPAN_MS },
        LAST_SAVE_MS,
      ),
    ).toBe(TASK_SPAN_MS)
    expect(taskElapsedMs({ ...state, stage: "review" }, TASK_START_MS + SMALL_SPAN_MS)).toBe(
      SMALL_SPAN_MS,
    )
  })

  test("has no time before the task started or for a settled task that never recorded its finish", () => {
    expect(taskElapsedMs({ ...base, stage: "develop" }, LAST_SAVE_MS)).toBeUndefined()
    expect(
      taskElapsedMs({ ...base, stage: "done", startedAt: TASK_START_MS }, LAST_SAVE_MS),
    ).toBeUndefined()
    expect(
      taskElapsedMs({ ...base, stage: "failed", startedAt: TASK_START_MS }, LAST_SAVE_MS),
    ).toBeUndefined()
  })

  test("never reports a negative span from a clock that moved back", () => {
    expect(
      taskElapsedMs({ ...base, stage: "develop", startedAt: LAST_SAVE_MS }, TASK_START_MS),
    ).toBe(0)
    expect(runElapsedMs({ startedAt: LAST_SAVE_MS }, TASK_START_MS)).toBe(0)
  })

  test("run tokens sum tasks and integration, and are absent while nothing was spent", () => {
    expect(runTokens({ tasks: {}, integrationTokens: undefined })).toBeUndefined()
    expect(
      runTokens({
        tasks: {
          a: { ...base, stage: "done", tokens: TASK_TOKENS },
          b: { ...base, stage: "done" },
        },
        integrationTokens: INTEGRATION_TOKENS,
      }),
    ).toEqual({ ...TASK_TOKENS, output: TASK_TOKENS.output + INTEGRATION_TOKENS.output })
  })
})

describe("run token stages", () => {
  test("run token stages sum tasks and integration, and are absent while nothing was spent", () => {
    expect(runTokenStages({ tasks: {}, integrationTokenStages: undefined })).toBeUndefined()
    expect(
      runTokenStages({
        tasks: {
          a: { ...base, stage: "done", tokenStages: { developer: TASK_TOKENS } },
          b: {
            ...base,
            stage: "done",
            tokenStages: { developer: TASK_TOKENS, reviewer: TASK_TOKENS },
          },
        },
        integrationTokenStages: { "integration-fix": INTEGRATION_TOKENS },
      }),
    ).toEqual({
      developer: sumTokens([TASK_TOKENS, TASK_TOKENS]),
      reviewer: TASK_TOKENS,
      "integration-fix": INTEGRATION_TOKENS,
    })
  })
})

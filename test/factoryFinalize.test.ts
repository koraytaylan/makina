import { expect, test } from "bun:test"
import { readFile } from "node:fs/promises"
import { join } from "node:path"
import { CHECKPOINT_FILE, planBranchName, slugDir } from "../src/checkpoint.ts"
import type { Checkpoint } from "../src/checkpointTypes.ts"
import { IMPLEMENT_COMMAND_NAME, STOP_PLAN_COMMAND_TEXT } from "../src/commandText.ts"
import { finalizeFactoryRun } from "../src/factoryFinalize.ts"
import { lastIntegrationAction, manualResumeAdvice } from "../src/factoryReport.ts"
import type { FactoryDeps, FactoryExecutionState } from "../src/factoryTypes.ts"
import { noop } from "../src/noop.ts"
import type { Plan, Task } from "../src/types.ts"
import { scratchDirectories } from "./execution.ts"

const SLUG = "0001-blocked-plan"
const scratch = scratchDirectories("makina-finalize-")

test("blocked unfinished tasks report the same cause in the checkpoint and the run report", async () => {
  const root = await scratch()
  const deps = { root, plan: { slug: SLUG } as Plan, log: noop } as unknown as FactoryDeps
  const checkpoint = { slug: SLUG, phase: "running", tasks: {} } as unknown as Checkpoint
  const blocked = { id: "add-negate" } as Task
  const state = {
    checkpoint,
    planBranch: planBranchName(SLUG),
    runnable: [blocked],
    statuses: new Map([[blocked.id, "todo"]]),
    failed: [],
  } as unknown as FactoryExecutionState
  const report = await finalizeFactoryRun(deps, state)
  const cause = "unfinished task(s) add-negate have no runnable dependencies"
  expect(report).toBe(`failed: ${cause} — refusing to complete ${SLUG}`)
  // The saved checkpoint carries the same cause, so the dashboard reads it too.
  expect(checkpoint.phase).toBe("failed")
  expect(checkpoint.failureReason).toBe(cause)
  const saved = JSON.parse(await readFile(join(slugDir(root, SLUG), CHECKPOINT_FILE), "utf8"))
  expect(saved).toMatchObject({ phase: "failed", failureReason: cause })
})

const MANUAL_RESUME_ADVICE = {
  "code-mode": `resume with /${IMPLEMENT_COMMAND_NAME} ${SLUG}`,
  direct: `resume with the implement tool with plan ${SLUG}`,
} as const

for (const toolCalling of ["code-mode", "direct"] as const) {
  test(`a stop at task-pool settlement keeps only landed tasks in the shared stopped-report wording on ${toolCalling}`, async () => {
    const root = await scratch()
    const cause = `stop requested from /${STOP_PLAN_COMMAND_TEXT.name}`
    const signal = { aborted: true, reason: new Error(cause) } as unknown as AbortSignal
    const deps = {
      root,
      plan: { slug: SLUG } as Plan,
      log: noop,
      signal,
      toolCalling,
    } as unknown as FactoryDeps
    const checkpoint = { slug: SLUG, phase: "running", tasks: {} } as unknown as Checkpoint
    const [landed, pending] = [{ id: "add-math" } as Task, { id: "add-sum" } as Task]
    const planBranch = planBranchName(SLUG)
    const state = {
      checkpoint,
      planBranch,
      runnable: [landed, pending],
      statuses: new Map([
        [landed.id, "done"],
        [pending.id, "todo"],
      ]),
      failed: [],
    } as unknown as FactoryExecutionState
    expect(await finalizeFactoryRun(deps, state)).toBe(
      `stopped safely: 1/2 task(s) landed; reason: ${cause}; in-flight role work was interrupted and only landed tasks are kept; the plan branch ${planBranch} is preserved; ${MANUAL_RESUME_ADVICE[toolCalling]}`,
    )
    expect(checkpoint).toMatchObject({ phase: "stopped", stopReason: cause })
  })
}

for (const toolCalling of ["code-mode", "direct"] as const) {
  test(`failed tasks save the chat report's cause, blocked dependents and reasons in the checkpoint on ${toolCalling}`, async () => {
    const root = await scratch()
    const deps = {
      root,
      plan: { slug: SLUG } as Plan,
      log: noop,
      toolCalling,
    } as unknown as FactoryDeps
    const checkpoint = {
      slug: SLUG,
      phase: "running",
      tasks: {
        "add-math": { stage: "failed", failureReason: "gate 'unit' failed twice" },
        "add-sum": { stage: "failed" },
      },
    } as unknown as Checkpoint
    const [math, sum, negate, landed] = ["add-math", "add-sum", "add-negate", "add-docs"].map(
      (id) => ({ id }) as Task,
    )
    const planBranch = planBranchName(SLUG)
    const state = {
      checkpoint,
      planBranch,
      runnable: [math, sum, negate, landed],
      statuses: new Map([
        ["add-math", "failed"],
        ["add-sum", "failed"],
        ["add-negate", "todo"],
        ["add-docs", "done"],
      ]),
      failed: ["add-math", "add-sum"],
    } as unknown as FactoryExecutionState
    const report = await finalizeFactoryRun(deps, state)
    const cause =
      "task(s) add-math, add-sum did not complete; task(s) add-negate were blocked by them; add-math: gate 'unit' failed twice"
    const retryStep = {
      "code-mode": `/${IMPLEMENT_COMMAND_NAME} ${SLUG}`,
      direct: `the implement tool with plan ${SLUG}`,
    }[toolCalling]
    expect(report).toBe(
      `failed: ${cause} — the plan branch ${planBranch} keeps every landed task; resolve the blocker before rerunning ${retryStep} to retry the failed ones`,
    )
    expect(checkpoint.phase).toBe("failed")
    expect(checkpoint.failureReason).toBe(cause)
    // The dashboard reason stays on one line.
    expect(checkpoint.failureReason).not.toContain("\n")
  })
}

for (const toolCalling of ["code-mode", "direct"] as const) {
  test(`a stop observed after every task landed stops before integration and persists its cause on ${toolCalling}`, async () => {
    const root = await scratch()
    const cause = "stop requested from the dashboard"
    // The task-pool settlement sees no stop; it arrives just before integration starts.
    let reads = 0
    const signal = {
      get aborted() {
        reads += 1
        return reads > 1
      },
      reason: new Error(cause),
    } as unknown as AbortSignal
    // No session API: starting integration would announce through it and throw.
    const deps = {
      root,
      plan: { slug: SLUG } as Plan,
      log: noop,
      signal,
      toolCalling,
    } as unknown as FactoryDeps
    const checkpoint = {
      slug: SLUG,
      phase: "running",
      tasks: { "add-math": { stage: "done" } },
    } as unknown as Checkpoint
    const landed = { id: "add-math" } as Task
    const planBranch = planBranchName(SLUG)
    const state = {
      checkpoint,
      planBranch,
      runnable: [landed],
      statuses: new Map([[landed.id, "done"]]),
      failed: [],
    } as unknown as FactoryExecutionState
    const report = await finalizeFactoryRun(deps, state)
    expect(report).toBe(
      `stopped safely before integration review; reason: ${cause}; the plan is not landed and every task stays landed; the plan branch ${planBranch} is preserved; ${MANUAL_RESUME_ADVICE[toolCalling]}`,
    )
    expect(checkpoint.phase).toBe("stopped")
    expect(checkpoint.stopReason).toBe(cause)
    const saved = JSON.parse(await readFile(join(slugDir(root, SLUG), CHECKPOINT_FILE), "utf8"))
    expect(saved).toMatchObject({ phase: "stopped", stopReason: cause })
  })
}

test("the last integration action is omitted only when the reported detail already names it", () => {
  const checkpoint = {
    integration: { rounds: 2, stalled: 0, lastDetail: "round 2: gate failed" },
  } as unknown as Checkpoint
  expect(lastIntegrationAction(checkpoint)).toBe("; last action: round 2: gate failed")
  expect(lastIntegrationAction(checkpoint, "round 2: gate failed")).toBe("")
  expect(
    lastIntegrationAction(checkpoint, "round 2: gate failed; no valid independent verdict"),
  ).toBe("")
  // A budget failure keeps naming its distinct last action.
  expect(lastIntegrationAction(checkpoint, "reached the 8-round integration ceiling")).toBe(
    "; last action: round 2: gate failed",
  )
  expect(lastIntegrationAction({ tasks: {} } as unknown as Checkpoint, "anything")).toBe("")
})

test("manual resume advice names the implement step each host calls", () => {
  expect(manualResumeAdvice("code-mode", "0001-add-math-module")).toBe(
    `resume with /${IMPLEMENT_COMMAND_NAME} 0001-add-math-module`,
  )
  expect(manualResumeAdvice("direct", "0001-add-math-module")).toBe(
    "resume with the implement tool with plan 0001-add-math-module",
  )
})

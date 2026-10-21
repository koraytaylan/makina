import { afterEach, expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { FactoryDeps, FactoryExecutionState } from "../src/factoryContext.ts"
import {
  finalizeFactoryRun,
  lastIntegrationAction,
  manualResumeAdvice,
} from "../src/factoryFinalize.ts"
import { noop } from "../src/noop.ts"
import type { Checkpoint, Plan, Task } from "../src/types.ts"

const SLUG = "0001-blocked-plan"
const roots: string[] = []

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

test("blocked unfinished tasks report the same cause in the checkpoint and the run report", async () => {
  const root = await mkdtemp(join(tmpdir(), "makina-finalize-"))
  roots.push(root)
  const deps = { root, plan: { slug: SLUG } as Plan, log: noop } as unknown as FactoryDeps
  const checkpoint = { slug: SLUG, phase: "running", tasks: {} } as unknown as Checkpoint
  const blocked = { id: "add-negate" } as Task
  const state = {
    checkpoint,
    planBranch: `makina/${SLUG}`,
    runnable: [blocked],
    statuses: new Map([[blocked.id, "todo"]]),
    failed: [],
  } as unknown as FactoryExecutionState
  const report = await finalizeFactoryRun(deps, state)
  const cause = "unfinished task(s) add-negate have no runnable dependencies"
  expect(report).toBe(`failed: ${cause} — refusing to complete ${SLUG}`)
  // The saved checkpoint is this object, so the dashboard reads the same cause.
  expect(checkpoint.phase).toBe("failed")
  expect(checkpoint.failureReason).toBe(cause)
})

test("failed tasks save the chat report's cause, blocked dependents and reasons in the checkpoint", async () => {
  const root = await mkdtemp(join(tmpdir(), "makina-finalize-"))
  roots.push(root)
  const deps = { root, plan: { slug: SLUG } as Plan, log: noop } as unknown as FactoryDeps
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
  const planBranch = `makina/${SLUG}`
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
  expect(report).toBe(
    `failed: ${cause} — the plan branch ${planBranch} keeps every landed task; resolve the blocker before rerunning /makina-implement to retry the failed ones`,
  )
  expect(checkpoint.phase).toBe("failed")
  expect(checkpoint.failureReason).toBe(cause)
  // The dashboard reason stays on one line.
  expect(checkpoint.failureReason).not.toContain("\n")
})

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

test("manual resume advice names the exact implement command the plugin strips", () => {
  expect(manualResumeAdvice("0001-add-math-module")).toBe(
    "resume with /makina-implement 0001-add-math-module",
  )
})

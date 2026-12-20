import { expect, test } from "bun:test"
import { chmod, mkdir, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { registeredTask } from "@makina/core/checkpoint.ts"
import { SUMMARY_COMMAND_NAME } from "@makina/core/commandText.ts"
import { withStateHome } from "@makina/core/test/env.ts"
import { scratchDirectories } from "@makina/core/test/execution.ts"
import { command, repository, textOf } from "./claudeBridgeHarness.ts"

const scratch = scratchDirectories("claude-phase4-dashboard-")

/** The one plan the tests publish, with a single runnable task. */
const PLAN_SLUG = "0001-add-widget"
const PLAN_LINE_PREFIX = `${PLAN_SLUG} (Add widget): `
/** Length of a SHA-1 object id; the run fixture needs one but never reads the commit it names. */
const OID_LENGTH = 40
const BASE_OID = "c".repeat(OID_LENGTH)
/** How long the running fixture's run has been going; the summary times it to the reader's clock. */
const RUN_SPAN_MS = 90_000
/** The shape of a plan line with no run, and of one with a live run; the plan's own status text is not matched. */
/** The two block lines of an idle view: nothing runs, and no watch is on. */
const IDLE_BLOCK_LINES = ["Nothing is running.", "The watch is off."]
/** The one block line of the live run: its subject, step and sentence. */
const WORKING_BLOCK_LINE = "Add widget · implement · 0 of 1 task landed · 1 running"
/** What an idle plan's queue row and the command behind its start button add above the plan line. */
const IDLE_QUEUE_LINES = ["Add widget", `  → /makina-implement ${PLAN_SLUG}`]
const IDLE_PLAN_LINE = /; run not started; progress 0\/1 tasks$/u
const RUNNING_PLAN_LINE = /^0001-add-widget \(Add widget\); run running; progress 0\/1 tasks/u
/** The run time a live run's line ends with, a minute and some seconds into the run. */
const ELAPSED_SUFFIX = /; elapsed 1m \d+s$/u
/** Mode that denies every read of a plan document, and the mode that restores it. */
const NO_ACCESS_MODE = 0o000
const FILE_MODE = 0o644

/** Publishes the plan under docs/plans with its one task packet, and no run. */
async function publishPlan(root: string): Promise<void> {
  const plan = join(root, "docs", "plans", PLAN_SLUG)
  await mkdir(join(plan, "tasks"), { recursive: true })
  await writeFile(
    join(plan, "STATUS.md"),
    "# Plan 0001 — Add widget\n- **Status:** Pending.\n- **Progress:** 0/1 tasks.\n- **Outcome:** Pending.\n",
  )
  await writeFile(join(plan, "PLAN.md"), "# Plan\nBuild the widget.\n")
  await writeFile(
    join(plan, "tasks", "0101-widget.md"),
    "---\nid: widget\ntitle: Build widget\nstatus: todo\n---\n",
  )
}

/** Starts a run of the published plan: a running checkpoint in develop, held by a live run lock. */
async function startRun(root: string): Promise<void> {
  const runDir = join(root, ".makina", "factory", PLAN_SLUG)
  await mkdir(runDir, { recursive: true })
  const now = Date.now()
  await writeFile(
    join(runDir, "state.json"),
    JSON.stringify({
      slug: PLAN_SLUG,
      planDir: `docs/plans/${PLAN_SLUG}`,
      baseBranch: "develop",
      base: BASE_OID,
      planBranch: `plan/${PLAN_SLUG}`,
      integrationWorktree: join(root, "wt"),
      startedAt: now - RUN_SPAN_MS,
      updatedAt: now,
      phase: "running",
      tasks: { widget: { ...registeredTask(), stage: "develop" } },
    }),
  )
  await writeFile(join(runDir, "run.lock"), "active\n")
}

test(`/${SUMMARY_COMMAND_NAME} summarizes an idle checkout whose plan has no run`, () =>
  withStateHome("claude-phase4-dashboard-idle-", async () => {
    const root = await repository(scratch)
    await publishPlan(root)
    const [header, nothing, watch, row, start, plan, extra] = textOf(
      await command(root, SUMMARY_COMMAND_NAME),
    ).split("\n")
    expect(header).toBe("idle; 1 plan.")
    expect([nothing, watch]).toEqual(IDLE_BLOCK_LINES)
    expect([row, start]).toEqual(IDLE_QUEUE_LINES)
    expect(plan?.startsWith(PLAN_LINE_PREFIX)).toBe(true)
    expect(plan).toMatch(IDLE_PLAN_LINE)
    expect(plan).not.toContain("elapsed")
    expect(extra).toBeUndefined()
  }))

test(`/${SUMMARY_COMMAND_NAME} summarizes a running checkout with its live run, progress and run time`, () =>
  withStateHome("claude-phase4-dashboard-running-", async () => {
    const root = await repository(scratch)
    await publishPlan(root)
    await startRun(root)
    const [header, block, stop, plan, extra] = textOf(
      await command(root, SUMMARY_COMMAND_NAME),
    ).split("\n")
    expect(header).toBe("working; 1 plan.")
    expect(block).toBe(WORKING_BLOCK_LINE)
    expect(stop).toBe(`  → /makina-stop-plan ${PLAN_SLUG}`)
    expect(plan).toMatch(RUNNING_PLAN_LINE)
    expect(plan).toMatch(ELAPSED_SUFFIX)
    expect(extra).toBeUndefined()
  }))

test(`/${SUMMARY_COMMAND_NAME} summarizes an unreadable plan with a warning and no start command`, () =>
  withStateHome("claude-phase4-dashboard-unreadable-", async () => {
    const root = await repository(scratch)
    await publishPlan(root)
    const planDocument = join(root, "docs", "plans", PLAN_SLUG, "PLAN.md")
    await chmod(planDocument, NO_ACCESS_MODE)
    try {
      const [header, nothing, watch, warning, plan, extra] = textOf(
        await command(root, SUMMARY_COMMAND_NAME),
      ).split("\n")
      expect(header).toBe("idle; 1 plan.")
      expect([nothing, watch]).toEqual(IDLE_BLOCK_LINES)
      expect(warning).toContain(PLAN_SLUG)
      expect(warning).toContain("permission denied")
      expect(warning).not.toContain("PLAN.md")
      expect(plan?.startsWith(PLAN_LINE_PREFIX)).toBe(true)
      expect(plan).toContain("; run not started; progress 0/1 tasks; unreadable: ")
      expect(plan).toContain("unreadable: could not read the plan files (permission denied)")
      expect(plan).not.toContain("PLAN.md")
      expect(extra).toBeUndefined()
    } finally {
      await chmod(planDocument, FILE_MODE)
    }
  }))

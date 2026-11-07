import { afterEach, expect, test } from "bun:test"
import { mkdir, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { stopRequested } from "../src/checkpointStop.ts"
import {
  commandUsage,
  IMPLEMENT_CHOICES_REQUEST_ARGUMENT,
  MOD_REQUEST_COMMAND_NAME,
} from "../src/claude/commandCatalog.ts"
import { runHostCommand } from "../src/claude/commands.ts"
import { bindDirectWorkflows } from "../src/claude/directBinding.ts"
import { planRow } from "../src/claude/panePlans.ts"
import { askThroughMod } from "../src/claude/planQuestions.ts"
import {
  IMPLEMENT_COMMAND_NAME,
  PLAN_COMMAND_NAME,
  REPAIR_COMMAND_NAME,
  STOP_PLAN_COMMAND_TEXT,
} from "../src/commandText.ts"
import { compareCodeUnits } from "../src/compare.ts"
import { loadDashboardPlans } from "../src/dashboard.ts"
import type { DirectWorkflows } from "../src/directWorkflows.ts"
import { commitAll } from "../src/gitTree.ts"
import { planDirPath } from "../src/planPaths.ts"
import type { MakinaToolResult } from "../src/pluginContract.ts"
import { repository } from "./claudeBridgeHarness.ts"
import { scratchDirectories } from "./execution.ts"
import { PLAN_SLUG, planRepository } from "./parityFixtures.ts"

const scratch = scratchDirectories("claude-direct-commands-")
const SESSION = "ses_direct"
/** A second plan waiting to be implemented, after the fixture's plan by number. */
const SECOND_SLUG = "0002-add-more-math"
/** A plan whose own record states it completed, so a bare implement passes over it. */
const COMPLETED_SLUG = "0003-finished-math"
/** An implementation refusal names itself once, never with a doubled refusal prefix. */
const SINGLE_REFUSAL_PREFIX = /^Makina implementation refused: (?!refused: )/u

let unbind: (() => void) | undefined
afterEach(() => {
  unbind?.()
  unbind = undefined
})

/** Binds recording direct workflows that answer every start with `result`; returns the starts they saw. */
function bindRecording(result: MakinaToolResult = { content: "started" }): unknown[] {
  const starts: unknown[] = []
  const record = (kind: string) => (start: object) => {
    starts.push({ kind, ...start })
    return Promise.resolve(result)
  }
  const direct: DirectWorkflows = {
    startPlanning: record("plan"),
    startImplementation: record("implement"),
    startRepair: record("repair"),
    planningStatus: () => undefined,
  }
  unbind = bindDirectWorkflows(direct)
  return starts
}

function run(root: string, name: string, args: string) {
  return runHostCommand({ projectDir: root, sessionId: SESSION }, name, args)
}

test("each direct command returns its start's one line, starting its workflow for the main session", async () => {
  const root = await scratch()
  await planRepository(root, true)
  const starts = bindRecording()
  expect(await run(root, PLAN_COMMAND_NAME, " add a cache ")).toEqual({ ok: true, text: "started" })
  expect(await run(root, IMPLEMENT_COMMAND_NAME, "1")).toEqual({ ok: true, text: "started" })
  expect(await run(root, REPAIR_COMMAND_NAME, "")).toEqual({ ok: true, text: "started" })
  expect(await run(root, REPAIR_COMMAND_NAME, ` ${PLAN_SLUG} `)).toEqual({
    ok: true,
    text: "started",
  })
  expect(starts).toEqual([
    { kind: "plan", sessionId: SESSION, objective: "add a cache", ask: askThroughMod },
    { kind: "implement", sessionId: SESSION, plan: "1" },
    { kind: "repair", sessionId: SESSION, target: "" },
    { kind: "repair", sessionId: SESSION, target: PLAN_SLUG },
  ])
})

test("an admitted implementation or repair answers one short line instead of the start's own text", async () => {
  const root = await scratch()
  await planRepository(root, true)
  bindRecording({ content: "Makina implementation started in the background ...", started: true })
  expect(await run(root, IMPLEMENT_COMMAND_NAME, "1")).toEqual({
    ok: true,
    text: `Implementing ${PLAN_SLUG}; /${STOP_PLAN_COMMAND_TEXT.name} 1 stops it.`,
  })
  expect(await run(root, IMPLEMENT_COMMAND_NAME, "")).toEqual({
    ok: true,
    text: `Implementing ${PLAN_SLUG}; /${STOP_PLAN_COMMAND_TEXT.name} 1 stops it.`,
  })
  expect(await run(root, REPAIR_COMMAND_NAME, ` ${PLAN_SLUG} `)).toEqual({
    ok: true,
    text: `Repairing ${PLAN_SLUG}; its verified outcome arrives as a summary.`,
  })
  expect(await run(root, REPAIR_COMMAND_NAME, "")).toEqual({
    ok: true,
    text: "Repairing every plan with an unfinished run; its verified outcome arrives as a summary.",
  })
})

test("a refused start keeps its full refusal text as the command's refusal", async () => {
  const root = await scratch()
  await planRepository(root, true)
  const refusal = "Makina factory refused to start: the run lock is held by another run"
  bindRecording({ content: refusal, failed: true })
  expect(await run(root, IMPLEMENT_COMMAND_NAME, "1")).toEqual({
    ok: false,
    reason: "command-failed",
    message: refusal,
  })
})

test("each direct command refuses without the main chat's session id, and starts nothing", async () => {
  const root = await repository(scratch)
  const starts = bindRecording()
  const names = [PLAN_COMMAND_NAME, IMPLEMENT_COMMAND_NAME, REPAIR_COMMAND_NAME]
  const results = await Promise.all(
    names.map((name) => runHostCommand({ projectDir: root }, name, "1")),
  )
  expect(results).toEqual(
    names.map((name) => ({
      ok: false,
      reason: "command-failed",
      message: `/${name} needs the main chat's session id, which Claude Code did not report; nothing was started`,
    })),
  )
  expect(starts).toEqual([])
})

test("plan without an objective refuses with its usage line, and starts nothing", async () => {
  const root = await repository(scratch)
  const starts = bindRecording()
  expect(await run(root, PLAN_COMMAND_NAME, "  ")).toEqual({
    ok: false,
    reason: "invalid-arguments",
    message: `Usage: ${commandUsage(PLAN_COMMAND_NAME)}`,
  })
  expect(starts).toEqual([])
})

/** Adds a committed plan directory whose own record states `status`, beside the fixture's plan. */
async function addPlan(root: string, slug: string, status: string): Promise<void> {
  const dir = planDirPath(root, slug)
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, "STATUS.md"), `---\nstatus: ${status}\n---\n# Status\n`)
  await commitAll(root, `chore: add ${slug}`)
}

test("a bare implement with no approved plan waiting refuses, and starts nothing", async () => {
  const root = await repository(scratch)
  const starts = bindRecording()
  expect(await run(root, IMPLEMENT_COMMAND_NAME, "  ")).toEqual({
    ok: false,
    reason: "command-failed",
    message: "No approved plan is waiting to be implemented; nothing was started.",
  })
  expect(starts).toEqual([])
})

test("a bare implement starts the one approved plan waiting, passing over a plan its record states completed", async () => {
  const root = await scratch()
  await planRepository(root, true)
  await addPlan(root, COMPLETED_SLUG, "completed")
  const starts = bindRecording()
  expect(await run(root, IMPLEMENT_COMMAND_NAME, "")).toEqual({ ok: true, text: "started" })
  expect(starts).toEqual([{ kind: "implement", sessionId: SESSION, plan: PLAN_SLUG }])
})

test("a bare implement with several plans waiting refuses naming them in plan-number order, and starts nothing", async () => {
  const root = await scratch()
  await planRepository(root, true)
  await addPlan(root, SECOND_SLUG, "todo")
  const starts = bindRecording()
  expect(await run(root, IMPLEMENT_COMMAND_NAME, "")).toEqual({
    ok: false,
    reason: "invalid-arguments",
    message: `Several approved plans are waiting to be implemented: ${PLAN_SLUG}, ${SECOND_SLUG}; name one with ${commandUsage(IMPLEMENT_COMMAND_NAME)}.`,
  })
  expect(starts).toEqual([])
})

test("the mod's implement-choices request lists the plans waiting, one per line in plan-number order", async () => {
  const root = await scratch()
  await planRepository(root, true)
  await addPlan(root, SECOND_SLUG, "todo")
  await addPlan(root, COMPLETED_SLUG, "completed")
  expect(await run(root, MOD_REQUEST_COMMAND_NAME, IMPLEMENT_CHOICES_REQUEST_ARGUMENT)).toEqual({
    ok: true,
    text: `${PLAN_SLUG}\n${SECOND_SLUG}`,
  })
})

test("the pane's start and resume buttons offer exactly the plans the implement-choices request lists", async () => {
  const root = await scratch()
  await planRepository(root, true)
  await addPlan(root, SECOND_SLUG, "todo")
  await addPlan(root, COMPLETED_SLUG, "completed")
  const rows = (await loadDashboardPlans(root)).map(planRow)
  const offered = rows
    .filter((row) => row.action === "start" || row.action === "resume")
    .map((row) => row.slug)
    .sort(compareCodeUnits)
  const choices = await run(root, MOD_REQUEST_COMMAND_NAME, IMPLEMENT_CHOICES_REQUEST_ARGUMENT)
  expect(choices).toEqual({ ok: true, text: offered.join("\n") })
  expect(offered).toEqual([PLAN_SLUG, SECOND_SLUG])
})

test("a plan row's slug names its plan for both commands a button runs, with their typed refusals", async () => {
  const root = await scratch()
  await planRepository(root, true)
  const starts = bindRecording({ content: "started", started: true })
  expect(await run(root, IMPLEMENT_COMMAND_NAME, PLAN_SLUG)).toMatchObject({ ok: true })
  expect(starts).toEqual([{ kind: "implement", sessionId: SESSION, plan: PLAN_SLUG }])
  // The stop resolves the slug to its plan, then refuses as typed: that plan has no active run.
  expect(await run(root, STOP_PLAN_COMMAND_TEXT.name, PLAN_SLUG)).toEqual({
    ok: false,
    reason: "command-failed",
    message: `/${STOP_PLAN_COMMAND_TEXT.name} did not run: no active Makina run for ${PLAN_SLUG}`,
  })
  expect(await stopRequested(root, PLAN_SLUG)).toBe(false)
})

test("implement checks its target read-only first, and a target it cannot load starts nothing", async () => {
  const root = await repository(scratch)
  const starts = bindRecording()
  const refused = await run(root, IMPLEMENT_COMMAND_NAME, "docs/plans/0009-missing")
  expect(refused).toMatchObject({ ok: false, reason: "command-failed" })
  expect(refused).toMatchObject({
    message: expect.stringMatching(SINGLE_REFUSAL_PREFIX),
  })
  expect(starts).toEqual([])
})

test("a refused start is the command's refusal, with the start's own text", async () => {
  const root = await repository(scratch)
  bindRecording({ content: "Makina repair refused: a repair is already pending", failed: true })
  expect(await run(root, REPAIR_COMMAND_NAME, "")).toEqual({
    ok: false,
    reason: "command-failed",
    message: "Makina repair refused: a repair is already pending",
  })
})

test("a direct command while no core instance is bound refuses and starts nothing", async () => {
  const root = await repository(scratch)
  const refused = await run(root, PLAN_COMMAND_NAME, "add a cache")
  expect(refused).toMatchObject({ ok: false, reason: "command-failed" })
  expect(refused).toMatchObject({
    message: expect.stringContaining(
      "Makina is not loaded in this session, so nothing was started",
    ),
  })
})

test("an unbind after a successor bound leaves the successor's workflows bound", async () => {
  const root = await repository(scratch)
  const first = bindRecording()
  const unbindFirst = unbind
  const second = bindRecording()
  unbindFirst?.()
  expect(await run(root, REPAIR_COMMAND_NAME, "")).toMatchObject({ ok: true })
  expect(first).toEqual([])
  expect(second).toHaveLength(1)
})

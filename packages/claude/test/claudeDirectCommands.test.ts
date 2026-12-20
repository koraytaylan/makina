import { afterEach, expect, test } from "bun:test"
import { mkdir, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { stopRequested } from "@makina/core/checkpointStop.ts"
import {
  IMPLEMENT_COMMAND_NAME,
  PLAN_COMMAND_NAME,
  REPAIR_COMMAND_NAME,
  STOP_PLAN_COMMAND_TEXT,
} from "@makina/core/commandText.ts"
import { compareCodeUnits } from "@makina/core/compare.ts"
import { loadDashboardPlans } from "@makina/core/dashboard.ts"
import type { DirectWorkflows } from "@makina/core/directWorkflows.ts"
import { commitAll } from "@makina/core/gitTree.ts"
import { planDirPath } from "@makina/core/planPaths.ts"
import type { MakinaToolResult } from "@makina/core/pluginContract.ts"
import { scratchDirectories } from "@makina/core/test/execution.ts"
import { commandUsage } from "../src/commandCatalog.ts"
import { runHostCommand } from "../src/commands.ts"
import { bindDirectWorkflows } from "../src/directBinding.ts"
import { planRows } from "../src/panePlans.ts"
import { repository } from "./claudeBridgeHarness.ts"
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
function bindRecording(
  result: MakinaToolResult = { content: "started" },
  item?: MakinaToolResult,
): unknown[] {
  const starts: unknown[] = []
  const record = (kind: string) => (start: object) => {
    starts.push({ kind, ...start })
    return Promise.resolve(result)
  }
  const direct: DirectWorkflows = {
    requestRestatement: record("restate"),
    startRestatedPlanning: record("plan"),
    startImplementation: record("implement"),
    startAutoImplementation: record("auto"),
    startItemImplementation: (start) => {
      if (item !== undefined) {
        starts.push({ kind: "item", ...start })
      }
      return Promise.resolve(item)
    },
    startRepair: record("repair"),
    watch: record("watch"),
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
  expect(await run(root, IMPLEMENT_COMMAND_NAME, "plan:1")).toEqual({ ok: true, text: "started" })
  expect(await run(root, REPAIR_COMMAND_NAME, "")).toEqual({ ok: true, text: "started" })
  expect(await run(root, REPAIR_COMMAND_NAME, ` ${PLAN_SLUG} `)).toEqual({
    ok: true,
    text: "started",
  })
  expect(starts).toEqual([
    { kind: "restate", sessionId: SESSION, objective: "add a cache" },
    {
      kind: "implement",
      sessionId: SESSION,
      plan: "1",
      expected: { root, directory: planDirPath(root, PLAN_SLUG) },
    },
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
  // A bare implement starts auto mode, whose own line is the command's whole answer.
  expect(await run(root, IMPLEMENT_COMMAND_NAME, "")).toEqual({
    ok: true,
    text: "Makina implementation started in the background ...",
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

test("an argument the tracker source names as an item starts that item's run, and no plan is looked up", async () => {
  const root = await scratch()
  const starts = bindRecording(
    { content: "plan start" },
    { content: "Makina implementation of #335 started: ...", started: true },
  )
  expect(await run(root, IMPLEMENT_COMMAND_NAME, " 335 ")).toEqual({
    ok: true,
    text: "Makina implementation of #335 started: ...",
  })
  expect(starts).toEqual([{ kind: "item", sessionId: SESSION, root, argument: "335" }])
})

test("a refused item start keeps its refusal as the command's refusal", async () => {
  const root = await scratch()
  const refusal =
    "Makina implementation refused: 335 is not an open item of GitHub that [source] selects"
  bindRecording({ content: "plan start" }, { content: refusal, failed: true })
  expect(await run(root, IMPLEMENT_COMMAND_NAME, "335")).toEqual({
    ok: false,
    reason: "command-failed",
    message: refusal,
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

test("a bare implement starts auto mode, and names nothing of its own", async () => {
  const root = await repository(scratch)
  const starts = bindRecording()
  expect(await run(root, IMPLEMENT_COMMAND_NAME, "  ")).toEqual({ ok: true, text: "started" })
  expect(starts).toEqual([{ kind: "auto", sessionId: SESSION, root: expect.any(String) }])
})

test("a bare implement starts auto mode whatever plans are waiting", async () => {
  const root = await scratch()
  await planRepository(root, true)
  await addPlan(root, SECOND_SLUG, "todo")
  await addPlan(root, COMPLETED_SLUG, "completed")
  const starts = bindRecording()
  expect(await run(root, IMPLEMENT_COMMAND_NAME, "")).toEqual({ ok: true, text: "started" })
  expect(starts).toEqual([{ kind: "auto", sessionId: SESSION, root: expect.any(String) }])
})

test("the pane's start and resume buttons offer exactly the plans auto mode would run", async () => {
  const root = await scratch()
  await planRepository(root, true)
  await addPlan(root, SECOND_SLUG, "todo")
  await addPlan(root, COMPLETED_SLUG, "completed")
  const rows = planRows(await loadDashboardPlans(root))
  const offered = rows
    .filter((row) => row.action === "start" || row.action === "resume")
    .map((row) => row.slug)
    .sort(compareCodeUnits)
  expect(offered).toEqual([PLAN_SLUG, SECOND_SLUG])
})

test("a plan row's slug names its plan for both commands a button runs, with their typed refusals", async () => {
  const root = await scratch()
  await planRepository(root, true)
  const starts = bindRecording({ content: "started", started: true })
  expect(await run(root, IMPLEMENT_COMMAND_NAME, PLAN_SLUG)).toMatchObject({ ok: true })
  expect(starts).toEqual([
    {
      kind: "implement",
      sessionId: SESSION,
      plan: PLAN_SLUG,
      expected: { root, directory: planDirPath(root, PLAN_SLUG) },
    },
  ])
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

import { afterEach, expect, test } from "bun:test"
import { commandUsage } from "../src/claude/commandCatalog.ts"
import { runHostCommand } from "../src/claude/commands.ts"
import { bindDirectWorkflows } from "../src/claude/directBinding.ts"
import { askThroughMod } from "../src/claude/planQuestions.ts"
import {
  IMPLEMENT_COMMAND_NAME,
  PLAN_COMMAND_NAME,
  REPAIR_COMMAND_NAME,
} from "../src/commandText.ts"
import type { DirectWorkflows } from "../src/directWorkflows.ts"
import type { MakinaToolResult } from "../src/pluginContract.ts"
import { repository } from "./claudeBridgeHarness.ts"
import { scratchDirectories } from "./execution.ts"
import { PLAN_SLUG, planRepository } from "./parityFixtures.ts"

const scratch = scratchDirectories("claude-direct-commands-")
const SESSION = "ses_direct"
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

test("plan and implement without an argument refuse with their usage line, and start nothing", async () => {
  const root = await repository(scratch)
  const starts = bindRecording()
  const names = [PLAN_COMMAND_NAME, IMPLEMENT_COMMAND_NAME] as const
  const results = await Promise.all(names.map((name) => run(root, name, "  ")))
  expect(results).toEqual(
    names.map((name) => ({
      ok: false,
      reason: "invalid-arguments",
      message: `Usage: ${commandUsage(name)}`,
    })),
  )
  expect(starts).toEqual([])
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

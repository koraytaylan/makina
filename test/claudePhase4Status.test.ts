import { expect, test } from "bun:test"
import {
  BRIDGE_POLL_TOOL,
  BRIDGE_STATUS_TOOL,
  MAX_STATUS_LINE_CHARACTERS,
} from "../src/claude/bridgeProtocol.ts"
import { IDLE_STATUS_LINE, readStatusLine, statusLineText } from "../src/claude/statusLine.ts"
import { PRODUCT_NAME } from "../src/commandText.ts"
import type { RunState } from "../src/dashboardTypes.ts"
import {
  captureMod,
  engineBridge,
  engineFor,
  modContext,
  passThrough,
  repository,
  type SessionStartHandler,
} from "./claudeBridgeHarness.ts"
import { toolResult } from "./claudeMcpHarness.ts"
import {
  pinnedAtStart,
  type SessionEndHandler,
  snapshot,
  waitForStatuses,
} from "./claudePhase4StatusFixtures.ts"
import { withStateHome } from "./env.ts"
import { scratchDirectories } from "./execution.ts"
import { within } from "./timing.ts"

const scratch = scratchDirectories("claude-phase4-status-")

/** The progress bar of 2 of 5 units done, as the footer and the status line draw it. */
const BAR = "████░░░░░░ 2/5"
/** A cause longer than the status line can carry, so the bound must cut it. */
const LONG_CAUSE_CHARACTERS = 1000

/** Every run state, so a per-phase claim is checked against all of them; typed to fail on a missing state. */
const EVERY_RUN_STATE: readonly RunState[] = Object.keys({
  running: true,
  integrating: true,
  stopping: true,
  stopped: true,
  failed: true,
  repairing: true,
  landed: true,
  interrupted: true,
  unverified: true,
} satisfies Record<RunState, true>) as RunState[]

test("the status line shows an idle session when it has no run", () => {
  expect(statusLineText(undefined)).toBe(IDLE_STATUS_LINE)
})

test("the status line shows a running run's label and progress", () => {
  expect(statusLineText(snapshot("running"))).toBe(`${PRODUCT_NAME}: running · ${BAR}`)
})

test("the status line shows a run that is stopping as stop requested", () => {
  expect(statusLineText(snapshot("stopping"))).toBe(`${PRODUCT_NAME}: stop requested · ${BAR}`)
})

test("the status line shows a failed run with its cause after its progress", () => {
  expect(statusLineText(snapshot("failed", { reason: "gate failed: tests" }))).toBe(
    `${PRODUCT_NAME}: failed · ${BAR} · gate failed: tests`,
  )
})

test("a failed run's long cause is cut so the status line stays within the bridge bound", () => {
  const line = statusLineText(snapshot("failed", { reason: "x".repeat(LONG_CAUSE_CHARACTERS) }))
  expect(line.length).toBeLessThanOrEqual(MAX_STATUS_LINE_CHARACTERS)
  expect(line.startsWith(`${PRODUCT_NAME}: failed · ${BAR} · `)).toBe(true)
})

test("a status line whose cause is zero-width marks is still bounded to the bridge limit", async () => {
  // truncateReason measures display width, so combining marks pass its cap; the line bound must hold by length.
  const readError = `a${"\u0301".repeat(LONG_CAUSE_CHARACTERS)}`
  const line = statusLineText(snapshot("running", { readError }))
  expect(line.length).toBeLessThanOrEqual(MAX_STATUS_LINE_CHARACTERS)
  const statuses = await pinnedAtStart(scratch, () => Promise.resolve(line))
  expect(statuses.at(-1)).toBe(line)
})

test("a live run shows no cause even when a stale one is recorded", () => {
  expect(statusLineText(snapshot("running", { reason: "stale" }))).toBe(
    `${PRODUCT_NAME}: running · ${BAR}`,
  )
})

test("a run with an unreadable plan record is never pinned as healthy, in any phase", () => {
  const readError = "plan files unreadable: tasks/0101-first.md: EACCES"
  expect(statusLineText(snapshot("running", { readError }))).toBe(
    `${PRODUCT_NAME}: running · ${BAR} · unreadable: ${readError}`,
  )
  expect(statusLineText(snapshot("failed", { reason: "gate failed", readError }))).toBe(
    `${PRODUCT_NAME}: failed · ${BAR} · gate failed · unreadable: ${readError}`,
  )
  for (const phase of EVERY_RUN_STATE) {
    expect(statusLineText(snapshot(phase, { readError }))).toContain(`unreadable: ${readError}`)
  }
})

test("a status read without a session id rejects rather than reporting idle", async () => {
  const root = await scratch()
  await expect(readStatusLine(root, undefined)).rejects.toThrow("no Claude Code session id")
})

test("a session with no checkpoint reads the idle status line from the engine", async () => {
  const root = await repository(scratch)
  await withStateHome("phase4-status-idle-", async () => {
    expect(await readStatusLine(root, "ses_without_a_run")).toBe(IDLE_STATUS_LINE)
  })
})

test("the mod pins the idle line the engine reports at session start", async () => {
  const statuses = await pinnedAtStart(scratch, () => Promise.resolve(statusLineText(undefined)))
  expect(statuses.at(-1)).toBe(IDLE_STATUS_LINE)
})

test("the mod pins the running line the engine reports", async () => {
  const statuses = await pinnedAtStart(scratch, () =>
    Promise.resolve(statusLineText(snapshot("running"))),
  )
  expect(statuses.at(-1)).toBe(`${PRODUCT_NAME}: running · ${BAR}`)
})

test("the mod pins the stop-requested line the engine reports", async () => {
  const statuses = await pinnedAtStart(scratch, () =>
    Promise.resolve(statusLineText(snapshot("stopping"))),
  )
  expect(statuses.at(-1)).toBe(`${PRODUCT_NAME}: stop requested · ${BAR}`)
})

test("the mod pins the failed line the engine reports, with its cause", async () => {
  const failed = snapshot("failed", { reason: "gate failed" })
  const statuses = await pinnedAtStart(scratch, () => Promise.resolve(statusLineText(failed)))
  expect(statuses.at(-1)).toBe(`${PRODUCT_NAME}: failed · ${BAR} · gate failed`)
})

test("a status change reaches the prompt on the mod's next refresh", async () => {
  const root = await repository(scratch)
  let current = statusLineText(undefined)
  const bridge = { ...engineBridge(root), readStatus: () => Promise.resolve(current) }
  const { ctx, statuses, periodic } = modContext(root, engineFor(bridge))
  const start = captureMod().get("session.start") as SessionStartHandler
  await within(start(ctx, { cwd: root, isInteractive: false }, passThrough), "session start")
  await waitForStatuses(statuses, 1)
  expect(statuses.at(-1)).toBe(IDLE_STATUS_LINE)
  current = statusLineText(snapshot("running"))
  periodic[0]?.fire()
  await waitForStatuses(statuses, 2)
  expect(statuses.at(-1)).toBe(`${PRODUCT_NAME}: running · ${BAR}`)
})

test("a status the engine cannot read is pinned as unavailable in plain words", async () => {
  const statuses = await pinnedAtStart(scratch, () =>
    Promise.reject(new Error("checkpoint is unreadable")),
  )
  expect(statuses.at(-1)).toBe(`${PRODUCT_NAME}: status unavailable: an unexpected error occurred`)
})

test("a host_status reply without a status line is pinned as unavailable, never as a stale line", async () => {
  const root = await repository(scratch)
  const malformed = (name: string): Promise<unknown> => {
    if (name === BRIDGE_POLL_TOOL) {
      return Promise.resolve(toolResult({ ok: true, items: [], closed: true }))
    }
    return Promise.resolve(toolResult({ ok: true, queued: 0, closed: false, commands: [] }))
  }
  const { ctx, statuses } = modContext(root, malformed)
  const start = captureMod().get("session.start") as SessionStartHandler
  await within(start(ctx, { cwd: root, isInteractive: false }, passThrough), "session start")
  await waitForStatuses(statuses, 1)
  expect(statuses.at(-1)).toStartWith(`${PRODUCT_NAME}: status unavailable: `)
  expect(statuses.at(-1)).not.toContain(BRIDGE_STATUS_TOOL)
})

test("ending the session clears the pinned status line", async () => {
  const root = await repository(scratch)
  const hooks = captureMod()
  const { ctx, statuses } = modContext(root, engineFor(engineBridge(root)))
  const start = hooks.get("session.start") as SessionStartHandler
  await within(start(ctx, { cwd: root, isInteractive: false }, passThrough), "session start")
  await waitForStatuses(statuses, 1)
  const end = hooks.get("session.end") as SessionEndHandler
  await within(end(ctx, { reason: "exit" }, passThrough), "session end")
  expect(statuses.at(-1)).toBeUndefined()
})

import { expect, test } from "bun:test"
import {
  BRIDGE_POLL_TOOL,
  BRIDGE_STATUS_TOOL,
  MAX_STATUS_LINE_CHARACTERS,
} from "../src/claude/bridgeProtocol.ts"
import { readStatusLine, statusLineText } from "../src/claude/statusLine.ts"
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
/** Status refreshes pinned once a running run has ended: the start's, the run's and the cleared one. */
const REFRESHES_AFTER_RUN_ENDS = 3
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

test("the status line is absent when the session has no run", () => {
  expect(statusLineText(undefined)).toBeUndefined()
})

test("the status line shows a running run's label and progress", () => {
  expect(statusLineText(snapshot("running"))).toBe(`running · ${BAR}`)
})

test("the status line shows a run that is stopping as stop requested", () => {
  expect(statusLineText(snapshot("stopping"))).toBe(`stop requested · ${BAR}`)
})

test("the status line shows a failed run with its cause after its progress", () => {
  expect(statusLineText(snapshot("failed", { reason: "gate failed: tests" }))).toBe(
    `failed · ${BAR} · gate failed: tests`,
  )
})

test("a failed run's long cause is cut so the status line stays within the bridge bound", () => {
  const line = statusLineText(snapshot("failed", { reason: "x".repeat(LONG_CAUSE_CHARACTERS) }))
  expect(line?.length).toBeLessThanOrEqual(MAX_STATUS_LINE_CHARACTERS)
  expect(line?.startsWith(`failed · ${BAR} · `)).toBe(true)
})

test("a status line whose cause is zero-width marks is still bounded to the bridge limit", async () => {
  // truncateReason measures display width, so combining marks pass its cap; the line bound must hold by length.
  const readError = `a${"\u0301".repeat(LONG_CAUSE_CHARACTERS)}`
  const line = statusLineText(snapshot("running", { readError }))
  expect(line?.length).toBeLessThanOrEqual(MAX_STATUS_LINE_CHARACTERS)
  const statuses = await pinnedAtStart(scratch, () => Promise.resolve(line))
  expect(statuses.at(-1)).toBe(line)
})

test("a live run shows no cause even when a stale one is recorded", () => {
  expect(statusLineText(snapshot("running", { reason: "stale" }))).toBe(`running · ${BAR}`)
})

test("a run with an unreadable plan record is never pinned as healthy, in any phase", () => {
  const readError = "plan files unreadable: tasks/0101-first.md: EACCES"
  expect(statusLineText(snapshot("running", { readError }))).toBe(
    `running · ${BAR} · unreadable: ${readError}`,
  )
  expect(statusLineText(snapshot("failed", { reason: "gate failed", readError }))).toBe(
    `failed · ${BAR} · gate failed · unreadable: ${readError}`,
  )
  for (const phase of EVERY_RUN_STATE) {
    expect(statusLineText(snapshot(phase, { readError }))).toContain(`unreadable: ${readError}`)
  }
})

test("a status read without a session id rejects rather than reporting idle", async () => {
  const root = await scratch()
  await expect(readStatusLine(root, undefined)).rejects.toThrow("no Claude Code session id")
})

test("a session with no checkpoint reads no status line from the engine", async () => {
  const root = await repository(scratch)
  await withStateHome("phase4-status-idle-", async () => {
    expect(await readStatusLine(root, "ses_without_a_run")).toBeUndefined()
  })
})

test("the mod clears the status at session start when the engine reports no run", async () => {
  const statuses = await pinnedAtStart(scratch, () => Promise.resolve(statusLineText(undefined)))
  expect(statuses).toEqual([undefined])
})

test("the mod pins the running line the engine reports", async () => {
  const statuses = await pinnedAtStart(scratch, () =>
    Promise.resolve(statusLineText(snapshot("running"))),
  )
  expect(statuses.at(-1)).toBe(`running · ${BAR}`)
})

test("the mod pins the stop-requested line the engine reports", async () => {
  const statuses = await pinnedAtStart(scratch, () =>
    Promise.resolve(statusLineText(snapshot("stopping"))),
  )
  expect(statuses.at(-1)).toBe(`stop requested · ${BAR}`)
})

test("the mod pins the failed line the engine reports, with its cause", async () => {
  const failed = snapshot("failed", { reason: "gate failed" })
  const statuses = await pinnedAtStart(scratch, () => Promise.resolve(statusLineText(failed)))
  expect(statuses.at(-1)).toBe(`failed · ${BAR} · gate failed`)
})

test("a status change reaches the prompt on the mod's next refresh", async () => {
  const root = await repository(scratch)
  let current = statusLineText(undefined)
  const bridge = { ...engineBridge(root), readStatus: () => Promise.resolve(current) }
  const { ctx, statuses, periodic } = modContext(root, engineFor(bridge))
  const start = captureMod().get("session.start") as SessionStartHandler
  await within(start(ctx, { cwd: root, isInteractive: false }, passThrough), "session start")
  await waitForStatuses(statuses, 1)
  expect(statuses.at(-1)).toBeUndefined()
  current = statusLineText(snapshot("running"))
  periodic[0]?.fire()
  await waitForStatuses(statuses, 2)
  expect(statuses.at(-1)).toBe(`running · ${BAR}`)
  current = undefined
  periodic[0]?.fire()
  await waitForStatuses(statuses, REFRESHES_AFTER_RUN_ENDS)
  expect(statuses.at(-1)).toBeUndefined()
})

test("a status the engine cannot read clears the status and goes to the debug log in plain words", async () => {
  const root = await repository(scratch)
  const bridge = {
    ...engineBridge(root),
    readStatus: () => Promise.reject(new Error("checkpoint is unreadable")),
  }
  const { ctx, statuses, logs, periodic } = modContext(root, engineFor(bridge))
  const start = captureMod().get("session.start") as SessionStartHandler
  await within(start(ctx, { cwd: root, isInteractive: false }, passThrough), "session start")
  await waitForStatuses(statuses, 1)
  expect(statuses).toEqual([undefined])
  const unavailable = "status unavailable: an unexpected error occurred"
  expect(logs).toContainEqual({ text: unavailable, to: "debug" })
  expect(logs.filter((log) => log.to === "transcript")).toEqual([])
  periodic[0]?.fire()
  await waitForStatuses(statuses, 2)
  expect(statuses).toEqual([undefined, undefined])
  expect(logs.filter((log) => log.text === unavailable)).toHaveLength(1)
})

test("a host_status reply without a status line is never pinned and is logged to debug", async () => {
  const root = await repository(scratch)
  const malformed = (name: string): Promise<unknown> => {
    if (name === BRIDGE_POLL_TOOL) {
      return Promise.resolve(toolResult({ ok: true, items: [], closed: true }))
    }
    return Promise.resolve(toolResult({ ok: true, queued: 0, closed: false, commands: [] }))
  }
  const { ctx, statuses, logs } = modContext(root, malformed)
  const start = captureMod().get("session.start") as SessionStartHandler
  await within(start(ctx, { cwd: root, isInteractive: false }, passThrough), "session start")
  await waitForStatuses(statuses, 1)
  expect(statuses).toEqual([undefined])
  const debug = logs.filter((log) => log.to === "debug").map((log) => log.text)
  expect(debug.some((text) => text.startsWith("status unavailable: "))).toBe(true)
  expect(debug.join("\n")).not.toContain(BRIDGE_STATUS_TOOL)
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

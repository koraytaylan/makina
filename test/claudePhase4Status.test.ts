import { expect, test } from "bun:test"
import { BAND_REQUEST_ARGUMENT, encodeBandModel } from "../src/claude/bandModel.ts"
import { BRIDGE_COMMAND_TOOL } from "../src/claude/bridgeProtocol.ts"
import { refreshTick } from "../src/claude/modStatus.ts"
import { progressBandHolder } from "../src/claude/progressBandHook.ts"
import {
  captureMod,
  engineBridge,
  engineFor,
  modContext,
  passThrough,
  repository,
  type SessionStartHandler,
} from "./claudeBridgeHarness.ts"
import { deliveryHarness, LIVE_SIGNAL } from "./claudeModDeliveryHarness.ts"
import { type SessionEndHandler, waitForStatuses } from "./claudePhase4StatusFixtures.ts"
import { scratchDirectories } from "./execution.ts"
import { pollUntil, within } from "./timing.ts"

const scratch = scratchDirectories("claude-phase4-status-")

/** Refresh ticks the test fires after the start's own. */
const LATER_TICKS = 2

/** The band line of a live run, as the engine answers the band request. */
const LIVE_BAND = "0001-band-run · running · ████░░░░░░ 2/5"

/** Attempts and spacing of the bounded wait for a fired tick's engine call. */
const TICK_WAIT = { attempts: 400, intervalMs: 5 }

/** The engine's answer to the band request: a live run's band; any other request goes unanswered. */
function liveBandAnswer(args: string) {
  if (args !== BAND_REQUEST_ARGUMENT) {
    return
  }
  return { ok: true, text: encodeBandModel({ text: LIVE_BAND }) }
}

/** Starts a main-chat mod over `root`'s engine and waits for the status clear it makes at start. */
async function startedMod(root: string) {
  const hooks = captureMod()
  const context = modContext(root, engineFor(engineBridge(root)))
  const start = hooks.get("session.start") as SessionStartHandler
  await within(
    start(context.ctx, { cwd: root, isInteractive: false }, passThrough),
    "session start",
  )
  await waitForStatuses(context.statuses, 1)
  return { hooks, ...context }
}

test("the mod clears a status line an earlier version pinned, once, at session start", async () => {
  const { statuses } = await startedMod(await repository(scratch))
  expect(statuses).toEqual([undefined])
})

test("the refresh tick reads the progress band through the engine and never pins a status", async () => {
  const { statuses, calls, periodic } = await startedMod(await repository(scratch))
  for (let tick = 1; tick <= LATER_TICKS; tick += 1) {
    periodic[0]?.fire()
  }
  const bandReads = () => calls.filter((tool) => tool === BRIDGE_COMMAND_TOOL).length
  expect(await pollUntil(() => bandReads() > 0, TICK_WAIT)).toBe(true)
  expect(statuses).toEqual([undefined])
})

test("a refresh tick while a run is live fills the band above the prompt and pins no status", async () => {
  const h = deliveryHarness({ command: liveBandAnswer })
  await refreshTick(h.$, LIVE_SIGNAL)
  expect(progressBandHolder().state).toEqual({ kind: "active", model: { text: LIVE_BAND } })
  expect(h.statuses).toEqual([])
})

test("ending the session pins no status", async () => {
  const { hooks, ctx, statuses } = await startedMod(await repository(scratch))
  const end = hooks.get("session.end") as SessionEndHandler
  await within(end(ctx, { reason: "exit" }, passThrough), "session end")
  expect(statuses).toEqual([undefined])
})

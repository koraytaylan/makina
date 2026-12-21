/** When the mod opens the dashboard pane by itself: work starts, or work starts needing a person; a close stays until something new. */
import { beforeEach, expect, test } from "bun:test"
import { PRODUCT_NAME, SUMMARY_COMMAND_NAME } from "@makina/core/commandText.ts"
import { registryKey } from "@makina/core/hostRegistry.ts"
import type { NowView } from "@makina/core/nowViewTypes.ts"
import { forEachSequentially } from "@makina/core/sequential.ts"
import { BAND_REQUEST_ARGUMENT, type BandEnvelope, encodeBandModel } from "../src/bandModel.ts"
import { BRIDGE_COMMAND_CALL } from "../src/bridgeProtocol.ts"
import { MOD_REQUEST_COMMAND_NAME } from "../src/commandCatalog.ts"
import { dashboardPaneModel } from "../src/dashboardPane.ts"
import { redrawRunViews } from "../src/modDelivery.ts"
import { PANE_OPEN_MEMORY_REGISTRY_NAME } from "../src/modPaneOpen.ts"
import { PANE_ID, PANE_TITLE } from "../src/paneModel.ts"
import { paneNowParts } from "../src/paneNow.ts"
import { progressBandHolder } from "../src/progressBandHook.ts"
import {
  forgetPaneHolder,
  paneContext,
  paneModelOf,
  paneReplies,
  planFixture,
} from "./claudeDashboardPaneFixtures.ts"
import { fakeEngine } from "./claudeFakeEngine.ts"
import {
  approvalView,
  failedView,
  gatesView,
  implementingView,
  watchingView,
} from "./claudePaneNowScenes.ts"

const SIGNAL = new AbortController().signal

beforeEach(() => {
  forgetPaneHolder()
  delete (globalThis as Record<symbol, unknown>)[registryKey(PANE_OPEN_MEMORY_REGISTRY_NAME)]
  const holder = progressBandHolder()
  holder.state = undefined
  holder.paneShown = undefined
})

/** The envelope the engine answers the band request with for `view`. */
function envelopeOf(view: NowView): BandEnvelope {
  return { band: view.band ?? null, opens: view.opens, pace: "live" }
}

/** Build the pane head and Now pages from `nextView`, matching the real engine. */
function paneRepliesForView(nextView: NowView): Record<string, unknown> {
  const { head, fragments } = paneNowParts(
    nextView,
    { head: { title: "", more: 0 }, items: [] },
    () => undefined,
  )
  return paneReplies(dashboardPaneModel([planFixture()], head), fragments)
}

/** A main-chat session whose pane is placed or not as the test says, and whose band request answers what the test sets. */
function session(placed = false) {
  const { ctx, logs } = paneContext()
  const opened: { readonly id: string; readonly title: string; readonly focus?: true }[] = []
  const toasts: string[] = []
  let answer = encodeBandModel(envelopeOf(watchingView()))
  let replies = paneReplies(paneModelOf([planFixture()]))
  let bandRequests = 0
  let invalidations = 0
  ctx.ui.invalidate = () => {
    invalidations += 1
  }
  let paneUnavailable = false
  ctx.http.fetch = fakeEngine(({ name, body }) => {
    if (name === BRIDGE_COMMAND_CALL && body.name === MOD_REQUEST_COMMAND_NAME) {
      if (body.args === BAND_REQUEST_ARGUMENT) {
        bandRequests += 1
        return { ok: true, text: answer }
      }
      if (paneUnavailable) {
        return { ok: false, reason: "command-failed", message: "pane unavailable" }
      }
      return replies[String(body.args)]
    }
    throw new Error(`unexpected call ${name}`)
  }).services.http.fetch
  const state = { placed, canPlace: true }
  ctx.ui.panes = () => {
    if (state.placed) {
      return Promise.resolve([{ id: PANE_ID, isPlaced: true }])
    }
    return Promise.resolve([])
  }
  ctx.ui.open = (pane) => {
    opened.push(pane)
    state.placed = state.canPlace
    return Promise.resolve({ isPlaced: state.canPlace })
  }
  ctx.ui.toast = (text) => {
    toasts.push(text)
  }
  return {
    ctx,
    logs,
    opened,
    toasts,
    state,
    /** The band request now answers `text`. */
    answer: (text: string) => {
      answer = text
    },
    /** Updates both band and pane answers from `nextView`, matching the real engine. */
    view: (nextView: NowView) => {
      answer = encodeBandModel(envelopeOf(nextView))
      replies = paneRepliesForView(nextView)
    },
    setPaneUnavailable: (value: boolean) => {
      paneUnavailable = value
    },
    counts: () => ({ bandRequests, invalidations }),
    /** One redraw of the run views, as an engine request makes it. */
    redraw: () => redrawRunViews(ctx, SIGNAL),
  }
}

test("a first look at a block that already needs a person opens nothing", async () => {
  const s = session()
  s.answer(encodeBandModel(envelopeOf(failedView())))
  await s.redraw()
  expect(s.opened).toEqual([])
  expect(s.toasts).toEqual([])
})

test("work that starts opens the pane once, without taking the keyboard, and the same work opens it no more", async () => {
  const s = session()
  await s.redraw()
  s.answer(encodeBandModel(envelopeOf(implementingView())))
  await s.redraw()
  expect(s.opened).toEqual([{ id: PANE_ID, title: PANE_TITLE }])
  expect(s.opened[0]).not.toHaveProperty("focus")
  await s.redraw()
  await s.redraw()
  expect(s.opened).toHaveLength(1)
  expect(s.toasts).toEqual([])
})

test("work that is already under way at the first look opens the pane", async () => {
  const s = session()
  s.answer(encodeBandModel(envelopeOf(implementingView())))
  await s.redraw()
  expect(s.opened).toEqual([{ id: PANE_ID, title: PANE_TITLE }])
})

test("a pane the person closed stays closed while the reason stays, and opens again for a new one", async () => {
  const s = session()
  s.answer(encodeBandModel(envelopeOf(implementingView())))
  await s.redraw()
  expect(s.opened).toHaveLength(1)
  s.state.placed = false
  await s.redraw()
  await s.redraw()
  expect(s.opened).toHaveLength(1)
  s.answer(encodeBandModel(envelopeOf(failedView())))
  await s.redraw()
  expect(s.opened).toHaveLength(2)
})

test("a plan that waits for approval opens the pane when it appears after the first look", async () => {
  const s = session()
  await s.redraw()
  s.answer(encodeBandModel(envelopeOf(approvalView())))
  await s.redraw()
  expect(s.opened).toHaveLength(1)
})

test("a pane that is already placed is not opened again, and what it saw is remembered", async () => {
  const s = session(true)
  s.view(gatesView())
  await s.redraw()
  expect(s.opened).toEqual([])
  s.state.placed = false
  await s.redraw()
  expect(s.opened).toEqual([])
})

test("a pane that could not be placed gives one toast naming the work and the command that opens the dashboard", async () => {
  const s = session()
  s.state.canPlace = false
  const view = implementingView()
  s.answer(encodeBandModel(envelopeOf(view)))
  await s.redraw()
  await s.redraw()
  const { band } = view
  expect(s.toasts).toEqual([
    `${PRODUCT_NAME}: ${band?.subject} — ${band?.text}. /${SUMMARY_COMMAND_NAME} opens the dashboard.`,
  ])
  expect(s.opened).toHaveLength(1)
})

test("a reason with no band to name it gives the toast of work that started", async () => {
  const s = session()
  s.state.canPlace = false
  s.answer(encodeBandModel({ band: null, opens: ["0001-a|work"], pace: "live" }))
  await s.redraw()
  expect(s.toasts).toEqual([
    `${PRODUCT_NAME}: work started. /${SUMMARY_COMMAND_NAME} opens the dashboard.`,
  ])
})

test("a session that is not the main chat opens nothing and remembers nothing", async () => {
  const s = session()
  const role = { ...s.ctx, env: { get: () => Promise.resolve("role rules") } }
  s.answer(encodeBandModel(envelopeOf(implementingView())))
  await redrawRunViews(role, SIGNAL)
  expect(s.opened).toEqual([])
  expect(s.toasts).toEqual([])
  await s.redraw()
  expect(s.opened).toHaveLength(1)
})

test("an unavailable reading opens nothing and changes nothing it remembers", async () => {
  const s = session()
  await s.redraw()
  await forEachSequentially(
    ["not json", JSON.stringify(implementingView().band), "null"],
    async (text) => {
      s.answer(text)
      await s.redraw()
    },
  )
  expect(s.opened).toEqual([])
  expect(s.toasts).toEqual([])
  s.answer(encodeBandModel(envelopeOf(implementingView())))
  await s.redraw()
  expect(s.opened).toHaveLength(1)
})

test("a refused band answer is an unavailable reading too", async () => {
  const s = session()
  s.ctx.http.fetch = fakeEngine(() => ({
    ok: false,
    reason: "command-failed",
    message: "refused",
  })).services.http.fetch
  await s.redraw()
  expect(s.opened).toEqual([])
})

test("when the pane is already placed, redraw derives the band reading from its head without calling the band", async () => {
  const s = session(true)
  s.view(gatesView())
  await s.redraw()
  expect(s.counts().bandRequests).toBe(0)
  expect(progressBandHolder().state?.kind).toBe("active")
  expect(s.counts().invalidations).toBe(1)
})

test("when openPaneForWork opens the pane, redraw does not issue a redundant second ui.render invalidation", async () => {
  const s = session(false)
  s.answer(encodeBandModel(envelopeOf(implementingView())))
  await s.redraw()
  expect(s.opened).toHaveLength(1)
  expect(s.counts().invalidations).toBe(1)
})

test("when a placed pane fails to refresh, redraw falls back to the band request", async () => {
  const s = session(true)
  s.answer(encodeBandModel(envelopeOf(gatesView())))
  s.setPaneUnavailable(true)
  await s.redraw()
  expect(s.counts().bandRequests).toBe(1)
  expect(progressBandHolder().state?.kind).toBe("active")
})

/**
 * `open the plan` and a press on a plan row's name: each opens and focuses the plan's tab and reads its
 * documents at once, while `open the plans` without a plan only selects the Plans tab.
 */

import { beforeEach, expect, test } from "bun:test"
import type { NowAction } from "@makina/core/nowViewTypes.ts"
import { sha256Hex } from "@makina/core/sha256.ts"
import { pollUntil } from "@makina/core/test/timing.ts"
import { BRIDGE_COMMAND_CALL } from "../src/bridgeProtocol.ts"
import { MOD_REQUEST_COMMAND_NAME } from "../src/commandCatalog.ts"
import {
  closeTabPress,
  openDashboardPane,
  openPlanDetailPress,
  refreshOpenPane,
  selectTabPress,
} from "../src/modPane.ts"
import { paneLogState, paneTabKey } from "../src/modPaneLog.ts"
import { openNowAction } from "../src/modPlanActions.ts"
import { PANE_NOW_TAB, PANE_PLANS_TAB } from "../src/paneDetailView.tsx"
import {
  encodePanePlanDocPage,
  type PanePlanDocLine,
  parsePanePlanDocRequest,
} from "../src/panePlanDocModel.ts"
import { progressBandHolder } from "../src/progressBandHook.ts"
import { captureMod } from "./claudeBridgeHarness.ts"
import {
  drawPane,
  forgetPaneHolder,
  paneContext,
  paneModelOf,
  paneReplies,
  planFixture,
  showPlansTab,
} from "./claudeDashboardPaneFixtures.ts"
import { fakeEngine } from "./claudeFakeEngine.ts"
import { POLL_ATTEMPTS, POLL_INTERVAL_MS } from "./claudeMcpHarness.ts"
import { drawnForm, drawnText, RECORDING_PRESSABLE_ELEMENTS } from "./claudeModUiHarness.ts"

const PLAN = "0007-read-widget"

const POLL = { attempts: POLL_ATTEMPTS, intervalMs: POLL_INTERVAL_MS }

/** A digest as the engine spells one. */
const DIGEST = sha256Hex("the plan")

const LINES: readonly PanePlanDocLine[] = [
  { kind: "file", text: "PLAN.md" },
  { kind: "text", text: "# Read widget" },
  { kind: "text", text: "It builds the widget." },
]

beforeEach(() => {
  forgetPaneHolder()
  showPlansTab()
})

/** The `open the plan(s)` action of the Now view, naming `plan` when given. */
function plansAction(plan?: string): NowAction {
  return { kind: "plans", label: "open the plan", primary: false, ...(plan && { plan }) }
}

/** A pane over a stubbed engine that answers its reads and the plan's documents, and records each request it was asked. */
function harness() {
  const hooks = captureMod()
  const { ctx } = paneContext()
  const requests: string[] = []
  const replies = paneReplies(paneModelOf([planFixture({ slug: PLAN, title: "Read the widget" })]))
  ctx.http.fetch = fakeEngine(({ name, body }) => {
    if (name !== BRIDGE_COMMAND_CALL || body.name !== MOD_REQUEST_COMMAND_NAME) {
      throw new Error(`unexpected call ${name}`)
    }
    const args = String(body.args)
    requests.push(args)
    const request = parsePanePlanDocRequest(args)
    if (request === undefined) {
      return replies[args]
    }
    const lines = LINES.slice(request.start)
    return {
      ok: true,
      text: encodePanePlanDocPage({
        digest: DIGEST,
        total: LINES.length,
        start: request.start,
        lines,
      }),
    }
  }).services.http.fetch
  ctx.ui.resolve = () => RECORDING_PRESSABLE_ELEMENTS
  return { hooks, ctx, requests }
}

test("open the plan with a plan opens and focuses its tab and reads its documents at once", async () => {
  const h = harness()
  await refreshOpenPane(h.ctx, new AbortController().signal)
  h.requests.length = 0
  openNowAction(h.ctx, plansAction(PLAN))
  const key = paneTabKey({ plan: PLAN })
  expect(paneLogState().tabs).toEqual([{ plan: PLAN }])
  expect(paneLogState().active).toBe(key)
  expect(await pollUntil(() => paneLogState().docs.has(key), POLL)).toBe(true)
  expect(h.requests.some((request) => parsePanePlanDocRequest(request)?.plan === PLAN)).toBe(true)
  expect(paneLogState().docs.get(key)).toEqual({ digest: DIGEST, lines: LINES })
  const tree = await drawPane(h.hooks, h.ctx)
  const drawn = drawnText(tree)
  expect(drawn).toContain("It builds the widget.")
  expect(drawn).toContain("Read the widget")
  expect(drawnText(drawnForm(tree, `tab-${key}`).children)).toEqual([" plan 0007 "])
})

test("open the plans without a plan selects the Plans tab and opens no tab", async () => {
  const h = harness()
  await refreshOpenPane(h.ctx, new AbortController().signal)
  paneLogState().active = PANE_NOW_TAB
  h.requests.length = 0
  openNowAction(h.ctx, plansAction())
  expect(paneLogState().active).toBe(PANE_PLANS_TAB)
  expect(paneLogState().tabs).toEqual([])
  await Bun.sleep(0)
  expect(h.requests.some((request) => parsePanePlanDocRequest(request) !== undefined)).toBe(false)
})

test("a press on a plan row's name opens the same tab as the action does", async () => {
  const h = harness()
  await refreshOpenPane(h.ctx, new AbortController().signal)
  const name = drawnForm(await drawPane(h.hooks, h.ctx), `plan-name-${PLAN}`)
  ;(name.onPress as () => void)()
  const key = paneTabKey({ plan: PLAN })
  expect(paneLogState().active).toBe(key)
  expect(await pollUntil(() => paneLogState().docs.has(key), POLL)).toBe(true)
  const again = drawnForm(await drawPane(h.hooks, h.ctx), `close-${key}`)
  expect(again).toBeDefined()
})

test("pressing the action for a plan whose tab is open focuses it again without a second tab", async () => {
  const h = harness()
  await refreshOpenPane(h.ctx, new AbortController().signal)
  openNowAction(h.ctx, plansAction(PLAN))
  paneLogState().active = PANE_PLANS_TAB
  openNowAction(h.ctx, plansAction(PLAN))
  expect(paneLogState().tabs).toEqual([{ plan: PLAN }])
  expect(paneLogState().active).toBe(paneTabKey({ plan: PLAN }))
})

test("tab presses invalidate ui.render, invalid plan slugs are ignored, and openDashboardPane marks paneShown", async () => {
  const h = harness()
  let invalidations = 0
  h.ctx.ui.invalidate = () => {
    invalidations += 1
  }
  h.ctx.ui.open = () => Promise.resolve({ isPlaced: true })
  expect(await openDashboardPane(h.ctx)).toBe(true)
  expect(progressBandHolder().paneShown).toBe(true)
  const beforeInvalidSlug = invalidations
  openPlanDetailPress(h.ctx, "invalid slug!")
  expect(paneLogState().tabs).toEqual([])
  expect(invalidations).toBe(beforeInvalidSlug)
  openPlanDetailPress(h.ctx, PLAN)
  expect(invalidations).toBeGreaterThan(beforeInvalidSlug)
  const key = paneTabKey({ plan: PLAN })
  expect(await pollUntil(() => paneLogState().docs.has(key), POLL)).toBe(true)
  expect(await pollUntil(() => invalidations >= beforeInvalidSlug + 2, POLL)).toBe(true)
  const beforeSwitch = invalidations
  selectTabPress(h.ctx, PANE_NOW_TAB)
  expect(invalidations).toBe(beforeSwitch + 1)
  closeTabPress(h.ctx, key)
  expect(invalidations).toBe(beforeSwitch + 2)
})

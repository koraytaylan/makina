/**
 * The run panel's task detail tabs, rendered through the real OpenTUI runtime: a press on a task
 * opens its detail beside the Now tab with its full log, and the detail tab closes with its ×.
 */

import { afterEach, expect, mock, test } from "bun:test"
import { writeFile } from "node:fs/promises"
import { SESSION_ID_FIELD } from "@makina/core/externalKeys.ts"
import type { TaskStageEvent } from "@makina/core/factoryTypes.ts"
import { recordedStage, type StageRecord, stageRecordPath } from "@makina/core/stageRecord.ts"
import { readTaskLog, taskLogRecorder } from "@makina/core/taskLogFile.ts"
import { useDashboardFixtures, withDashboardState } from "@makina/core/test/dashboardFixtures.ts"
import { scratchDirectories } from "@makina/core/test/execution.ts"
import { pollUntil } from "@makina/core/test/timing.ts"
import type { TestRendererSetup } from "@opentui/core/testing"
import { testRender } from "@opentui/solid"
import { sidebarClaim, sidebarContext, waitForFrame } from "./tuiSidebarFixture.ts"

const scratch = scratchDirectories("makina-sidebar-detail-")

const WIDTH = 60

const HEIGHT = 40

const PLAN = "0001-add-widget"

const TASK = "widget"

/** Stage events the fixture reports; the card keeps only the newest of them, the detail keeps all. */
const EVENT_COUNT = 8

const FIRST_AT = 1000

/** Polls the task's log file, at this many milliseconds a poll, until it holds every event. */
const LOG_INTERVAL_MS = 5

const LOG_ATTEMPTS = 400

let setup: TestRendererSetup | undefined

afterEach(async () => {
  await setup?.dispose().catch(() => undefined)
  setup = undefined
  mock.restore()
})

/** The stage events of the fixture's task, one develop round each. */
function rounds(root: string): TaskStageEvent[] {
  return Array.from({ length: EVENT_COUNT }, (_, index) => ({
    root,
    plan: PLAN,
    task: TASK,
    stage: "develop",
    note: `round ${index + 1}`,
    at: FIRST_AT + index,
  }))
}

/** The row and column of the first frame line containing `needle`. */
function locate(frame: string, needle: string): { x: number; y: number } {
  const lines = frame.split("\n")
  const y = lines.findIndex((line) => line.includes(needle))
  if (y < 0) {
    throw new Error(`The frame shows no ${needle}`)
  }
  return { x: (lines[y] ?? "").indexOf(needle), y }
}

test("a press on a task opens its detail tab with the full log, and × closes it", async () => {
  await withDashboardState(scratch, "sidebar-detail", async ({ root, stateBase }) => {
    await useDashboardFixtures(root, stateBase)
    const events = rounds(root)
    const record = events.reduce<StageRecord>((value, event) => recordedStage(value, event), {
      cards: {},
      recent: [],
    })
    await writeFile(stageRecordPath(root, PLAN), JSON.stringify(record))
    const recordLog = taskLogRecorder(() => undefined)
    for (const event of events) {
      recordLog(event)
    }
    await pollUntil(async () => (await readTaskLog(root, PLAN, TASK))?.length === EVENT_COUNT, {
      attempts: LOG_ATTEMPTS,
      intervalMs: LOG_INTERVAL_MS,
    })
    const claim = sidebarClaim(sidebarContext(root))
    setup = await testRender(() => claim({ [SESSION_ID_FIELD]: "sidebar" } as never) as never, {
      width: WIDTH,
      height: HEIGHT,
    })
    const overview = await waitForFrame(setup, ["WORKING", "Build widget", "round 8"])
    // The card keeps only the newest lines: the first round is not on the Now tab.
    expect(overview).not.toContain("round 1")

    const card = locate(overview, "Build widget")
    await setup?.mockMouse.click(card.x, card.y)
    const detail = await waitForFrame(setup, ["LOG", "round 1"])
    expect(detail).toContain("widget")
    expect(detail).toContain("develop")
    expect(detail).toContain(`LOG ${EVENT_COUNT}`)
    expect(detail).toContain("› develop · round 1")
    expect(detail).toContain("› develop · round 8")
    expect(detail).not.toContain("WORKING")

    const close = locate(detail, "×")
    await setup?.mockMouse.click(close.x, close.y)
    const back = await waitForFrame(setup, ["WORKING", "Build widget"])
    expect(back).not.toContain("LOG")
    expect(back).not.toContain("×")
  })
})

test("detailEntry maps settled run executions without stage cards to done instead of in_progress", async () => {
  const { detailEntry } = await import("../src/tuiSidebarLive.ts")
  const { INTEGRATION_CARD } = await import("@makina/core/taskStages.ts")
  const { nowView } = await import("@makina/core/nowView.ts")
  const { inputs, NOW, plan } = await import("@makina/core/test/nowViewFixture.ts")
  for (const execution of ["complete", "in review"] as const) {
    const settled = plan("0001-settled", { execution })
    const entry = detailEntry(
      {
        origin: { sessionId: "sidebar", root: "repo" },
        view: nowView(inputs({ plans: [settled] }), NOW),
        plans: [settled],
        records: new Map(),
        at: NOW,
        logs: new Map(),
      },
      { plan: settled.slug, task: INTEGRATION_CARD },
    )
    expect(entry?.task.status).toBe("done")
  }
})

test("switching sessions resets open detail tabs back to the Now tab and reloads", async () => {
  await withDashboardState(scratch, "sidebar-switch", async ({ root, stateBase }) => {
    await useDashboardFixtures(root, stateBase)
    const events = rounds(root)
    const record = events.reduce<StageRecord>((value, event) => recordedStage(value, event), {
      cards: {},
      recent: [],
    })
    await writeFile(stageRecordPath(root, PLAN), JSON.stringify(record))
    const { createSignal } = await import("solid-js")
    const { RUN_PANEL_NAME } = await import("../src/runPanel.ts")
    const { registerRunSidebar } = await import("../src/tuiSidebarRun.tsx")
    const [session, setSession] = createSignal("session-a")
    let rendered: (() => unknown) | undefined
    const context = {
      ...sidebarContext(root),
      ui: {
        slot: (spec: unknown) => {
          const entry = spec as { render: (input: Record<string, string>) => unknown }
          rendered = () =>
            entry.render({
              name: RUN_PANEL_NAME,
              get [SESSION_ID_FIELD]() {
                return session()
              },
            })
          return () => undefined
        },
      },
    } as unknown as Parameters<typeof registerRunSidebar>[0]
    registerRunSidebar(context)
    setup = await testRender(() => (rendered?.() ?? null) as never, {
      width: WIDTH,
      height: HEIGHT,
    })
    const overview = await waitForFrame(setup, ["WORKING", "Build widget"])
    const card = locate(overview, "Build widget")
    await setup?.mockMouse.click(card.x, card.y)
    await waitForFrame(setup, ["LOG"])
    setSession("session-b")
    const afterSwitch = await waitForFrame(setup, ["WORKING", "Build widget"])
    expect(afterSwitch).not.toContain("×")
  })
})

/**
 * The run panel's reading of a run's stage record, rendered through the real OpenTUI
 * runtime: a running task's card shows the note and model of its stage, and the panel
 * lists the newest stage events.
 */

import { afterEach, expect, mock, test } from "bun:test"
import { writeFile } from "node:fs/promises"
import { SESSION_ID_FIELD } from "@makina/core/externalKeys.ts"
import { recordedStage, type StageRecord, stageRecordPath } from "@makina/core/stageRecord.ts"
import { useDashboardFixtures, withDashboardState } from "@makina/core/test/dashboardFixtures.ts"
import { scratchDirectories } from "@makina/core/test/execution.ts"
import type { TestRendererSetup } from "@opentui/core/testing"
import { testRender } from "@opentui/solid"
import { sidebarClaim, sidebarContext, waitForFrame } from "./tuiSidebarFixture.ts"

const scratch = scratchDirectories("makina-sidebar-stages-")

const WIDTH = 60

const HEIGHT = 30

const PLAN = "0001-add-widget"

/** How long before the develop stage the fixture's prepare stage began. */
const PREPARE_LEAD_MS = 1000

/** The recent list's heading with the count of the fixture's two events. */
const RECENT_HEADING = /^RECENT 2$/u

const EMPTY: StageRecord = { cards: {}, recent: [] }

let setup: TestRendererSetup | undefined

afterEach(async () => {
  await setup?.dispose().catch(() => undefined)
  setup = undefined
  mock.restore()
})

test("a running task's card shows the note and model of its stage record, and the panel lists the recent events", async () => {
  await withDashboardState(scratch, "sidebar-stages", async ({ root, stateBase }) => {
    await useDashboardFixtures(root, stateBase)
    const at = Date.now()
    const prepared = recordedStage(EMPTY, {
      root,
      plan: PLAN,
      task: "widget",
      stage: "prepare",
      at: at - PREPARE_LEAD_MS,
    })
    const record = recordedStage(prepared, {
      root,
      plan: PLAN,
      task: "widget",
      stage: "develop",
      note: "round 2 of 3",
      model: "fake/dev",
      at,
    })
    await writeFile(stageRecordPath(root, PLAN), JSON.stringify(record))
    const claim = sidebarClaim(sidebarContext(root))
    setup = await testRender(() => claim({ [SESSION_ID_FIELD]: "sidebar" } as never) as never, {
      width: WIDTH,
      height: HEIGHT,
    })
    const frame = await waitForFrame(setup, ["RUNNING", "Build widget", "RECENT"])
    // The card's detail line: the stage's note, then its model, then its clock.
    expect(frame).toContain("round 2 of 3 · fake/dev · ")
    expect(frame).toContain(" in develop")
    // Both events are listed under their heading, with the note of the one that has it.
    const lines = frame.split("\n").map((line) => line.trim())
    const heading = lines.findIndex((line) => line.startsWith("RECENT"))
    expect(lines[heading]).toMatch(RECENT_HEADING)
    // Newest first, each after its age.
    const listed = lines.slice(heading + 1, heading + 1 + record.recent.length)
    expect(listed.map((line) => line.slice(line.indexOf(" ago · ")))).toEqual([
      " ago · widget: develop — round 2 of 3",
      " ago · widget: prepare",
    ])
  })
})

test("a live run with no stage record draws its task without a note and lists no recent events", async () => {
  await withDashboardState(scratch, "sidebar-no-stages", async ({ root, stateBase }) => {
    await useDashboardFixtures(root, stateBase)
    const claim = sidebarClaim(sidebarContext(root))
    setup = await testRender(() => claim({ [SESSION_ID_FIELD]: "sidebar" } as never) as never, {
      width: WIDTH,
      height: HEIGHT,
    })
    const frame = await waitForFrame(setup, ["RUNNING", "Build widget"])
    expect(frame).not.toContain("RECENT")
    expect(frame).not.toContain(" in develop")
  })
})

test("a running task's card draws its newest log lines under its stage, each with its glyph", async () => {
  await withDashboardState(scratch, "sidebar-card-log", async ({ root, stateBase }) => {
    await useDashboardFixtures(root, stateBase)
    const at = Date.now()
    const events = [
      { stage: "develop", note: "round 1", at: at - PREPARE_LEAD_MS },
      { stage: "gate", note: "queued, lint", logKind: "queued" as const, at: at - 1 },
      { stage: "gate", note: "lint · 3 errors", logKind: "output" as const, at },
    ]
    const record = events.reduce<StageRecord>(
      (value, event) => recordedStage(value, { root, plan: PLAN, task: "widget", ...event }),
      EMPTY,
    )
    await writeFile(stageRecordPath(root, PLAN), JSON.stringify(record))
    const claim = sidebarClaim(sidebarContext(root))
    setup = await testRender(() => claim({ [SESSION_ID_FIELD]: "sidebar" } as never) as never, {
      width: WIDTH,
      height: HEIGHT,
    })
    const frame = await waitForFrame(setup, ["RUNNING", "Build widget"])
    expect(frame).toContain("› develop · round 1")
    expect(frame).toContain("⧗ queued, lint")
    expect(frame).toContain("$ lint · 3 errors")
  })
})

/**
 * Tests for Commit 10 OpenCode presentation fixes: `watchLines` banner above blocks when active or
 * unverified (suppressed when idle), and `TaskDetailView` rendering static status icon when ended
 * vs animated spinner when in progress.
 */
import { afterEach, expect, test } from "bun:test"
import { IN_PROGRESS_KEY } from "@makina/core/externalKeys.ts"
import { nowView } from "@makina/core/nowView.ts"
import { RUN_TASK_MARKS } from "@makina/core/runTaskView.ts"
import { inputs, NOW } from "@makina/core/test/nowViewFixture.ts"
import type { Context as TuiContext } from "@opencode/plugin/tui/plugin"
import type { TestRendererSetup } from "@opentui/core/testing"
import { testRender } from "@opentui/solid"
import type { Drawing } from "../src/nowDrawText.ts"
import { watchLines } from "../src/nowDrawView.ts"
import { sidebarPalette } from "../src/tuiPalette.ts"
import { TaskDetailView } from "../src/tuiTaskDetail.tsx"
import { SCENARIOS, WIDE } from "./nowPanelScenarios.ts"
import { sidebarContext } from "./tuiSidebarFixture.ts"

const TEST_SPINNER = "⠋"
const DETAIL_HEIGHT = 12
let setup: TestRendererSetup | undefined

afterEach(async () => {
  await setup?.dispose().catch(() => undefined)
  setup = undefined
})

test("watchLines draws active and warning banners when idle is absent, and returns nothing when idle", () => {
  const drawing: Drawing = { width: WIDE, narrow: false, spinner: TEST_SPINNER }
  const scenario = SCENARIOS.find((entry) => entry.name === "an implementing run")
  if (scenario === undefined) {
    throw new Error("missing scenario")
  }
  const base = nowView(scenario.make(), NOW)
  const activeLines = watchLines(
    {
      ...base,
      idle: undefined,
      watch: { kind: "on", text: "Watching GitHub issues", last: "Last: read #42" },
    },
    drawing,
  )
  expect(activeLines.map((line) => line.left.map((p) => p.text).join(""))).toEqual([
    "Watching GitHub issues",
    "Last: read #42",
  ])
  expect(activeLines[0]?.left[0]?.hue).toBe("muted")

  const warned = watchLines(
    {
      ...base,
      idle: undefined,
      watch: { kind: "unverified", text: "Watch unverified: token missing" },
    },
    drawing,
  )
  expect(warned[0]?.left[0]?.hue).toBe("warning")

  const idle = nowView(inputs(), NOW)
  expect(
    watchLines({ ...idle, watch: { kind: "on", text: "Watching GitHub issues" } }, drawing),
  ).toEqual([])
})

test("TaskDetailView renders a static status mark for done/failed tasks and the spinner only while in progress", async () => {
  const context = sidebarContext("repo") as TuiContext
  const palette = sidebarPalette(context)
  const baseTask = { id: "T1", title: "Finish setup", dependsOn: [], filePath: "tasks/T1.md" }

  setup = await testRender(
    () => (
      <TaskDetailView
        entry={{
          task: { ...baseTask, status: "done", stage: "develop" },
          plan: "0001-demo",
          status: "done",
          cause: undefined,
          detail: "",
        }}
        read={{ lines: [] }}
        width={WIDE}
        spinner={TEST_SPINNER}
        palette={palette}
        theme={context.theme}
      />
    ),
    { width: WIDE, height: DETAIL_HEIGHT },
  )
  await setup.renderOnce()
  const doneFrame = setup.captureCharFrame()
  expect(doneFrame).toContain(`${RUN_TASK_MARKS.done.icon} T1`)
  expect(doneFrame).not.toContain(`${TEST_SPINNER} T1`)
  await setup.dispose()

  setup = await testRender(
    () => (
      <TaskDetailView
        entry={{
          task: { ...baseTask, status: IN_PROGRESS_KEY, stage: "develop" },
          plan: "0001-demo",
          status: IN_PROGRESS_KEY,
          cause: undefined,
          detail: "",
        }}
        read={{ lines: [] }}
        width={WIDE}
        spinner={TEST_SPINNER}
        palette={palette}
        theme={context.theme}
      />
    ),
    { width: WIDE, height: DETAIL_HEIGHT },
  )
  await setup.renderOnce()
  expect(setup.captureCharFrame()).toContain(`${TEST_SPINNER} T1`)
})

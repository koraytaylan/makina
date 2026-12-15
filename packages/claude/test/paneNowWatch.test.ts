/**
 * Tests for the Claude dashboard Now tab watch banner: draws above blocks when `watch.kind !== "off"`
 * and `idle === undefined`, renders `watch.last`, applies warning styling for unverified/unreadable
 * watches, and stays hidden when idle already renders watch text.
 */
import { expect, test } from "bun:test"
import { dashboardPaneTree } from "../src/dashboardPaneView.tsx"
import { drawnElements, RECORDING_STYLED_ELEMENTS } from "./claudeModUiHarness.ts"
import { paneLines, paneNowOf } from "./claudePaneNowLayout.ts"
import { implementingView, watchingView } from "./claudePaneNowScenes.ts"

const WIDE = 60

test("the watch banner draws above blocks when watch is active and uses warning tone when unverified", () => {
  const base = implementingView()
  const activeLines = paneLines(
    {
      ...base,
      idle: undefined,
      watch: { kind: "on", text: "Watch: GitHub · polling every 30s", last: "last check 10:00" },
    },
    WIDE,
  )
  const watchIndex = activeLines.findIndex((line) => line.includes("Watch: GitHub"))
  const workingIndex = activeLines.findIndex((line) => line.includes("WORKING"))
  expect(watchIndex).toBeGreaterThan(-1)
  expect(workingIndex).toBeGreaterThan(watchIndex)
  expect(activeLines.some((line) => line.includes("last check 10:00"))).toBe(true)

  const tree = dashboardPaneTree(
    RECORDING_STYLED_ELEMENTS,
    {
      now: paneNowOf({
        ...base,
        idle: undefined,
        watch: { kind: "unverified", text: "Watch unverified: token missing" },
      }),
      plans: { total: 0, digest: "0", rows: [] },
    },
    { frame: 0, columns: WIDE },
  )
  const banner = drawnElements(tree).find(
    (element) => element.children === "Watch unverified: token missing",
  )
  expect(banner?.props).toMatchObject({ color: "warning" })
})

test("idle views do not render a duplicate watch banner above blocks", () => {
  const idle = watchingView()
  const lines = paneLines(idle, WIDE)
  const matches = lines.filter((line) => line.includes("Watching GitHub issues"))
  expect(matches).toHaveLength(1)
})

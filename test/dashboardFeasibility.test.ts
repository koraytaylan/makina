import { expect, test } from "bun:test"
import {
  dashboardLabelLimit,
  dashboardSidebarWidth,
  detailContentWidth,
} from "../src/dashboardLayout.ts"
import { layoutTaskWaves, type WaveTask } from "../src/dashboardWaves.ts"

const TERMINAL_CLIPPED = 24
const TERMINAL_NARROW = 40
const TERMINAL_DETAIL = 55
const TERMINAL_WIDE = 180
/** The sidebar never shrinks below this while the terminal is wider. */
const MINIMUM_SIDEBAR_COLUMNS = 28
/** Sidebar label columns left by the minimum sidebar. */
const MINIMUM_LABEL_COLUMNS = 23
/** Timeline columns a 55-column terminal leaves: a 24-column viewport less its scrollbar. */
const DETAIL_TIMELINE_COLUMNS = 23
/** Timeline columns a 40-column terminal leaves: a 9-column viewport less its scrollbar. */
const NARROW_TIMELINE_COLUMNS = 8
const COMPACT_WAVES = 4

/** A dependency chain whose tasks fall in one wave each. */
function chain(length: number): WaveTask[] {
  return Array.from({ length }, (_, index) => ({
    id: `t${index}`,
    title: `Task ${index}`,
    status: "todo",
    dependsOn: [index - 1].filter((previous) => previous >= 0).map((previous) => `t${previous}`),
  }))
}

test("a 24-column terminal is all sidebar and leaves no detail columns", () => {
  expect(dashboardSidebarWidth(TERMINAL_CLIPPED)).toBe(TERMINAL_CLIPPED)
  expect(detailContentWidth(TERMINAL_CLIPPED)).toBe(0)
})

test("narrow terminals keep the minimum sidebar and its label budget", () => {
  expect(dashboardSidebarWidth(TERMINAL_NARROW)).toBe(MINIMUM_SIDEBAR_COLUMNS)
  expect(dashboardSidebarWidth(TERMINAL_DETAIL)).toBe(MINIMUM_SIDEBAR_COLUMNS)
  expect(dashboardLabelLimit(TERMINAL_DETAIL)).toBe(MINIMUM_LABEL_COLUMNS)
})

test("the timeline is laid out inside the detail viewport, leaving its scrollbar column", () => {
  expect(detailContentWidth(TERMINAL_DETAIL)).toBe(DETAIL_TIMELINE_COLUMNS)
  expect(detailContentWidth(TERMINAL_NARROW)).toBe(NARROW_TIMELINE_COLUMNS)
})

test("four dependency waves force compact mode in both narrow detail viewports", () => {
  const tasks = chain(COMPACT_WAVES)
  expect(layoutTaskWaves(tasks, detailContentWidth(TERMINAL_WIDE)).mode).toBe("chart")
  for (const terminal of [TERMINAL_NARROW, TERMINAL_DETAIL]) {
    expect(layoutTaskWaves(tasks, detailContentWidth(terminal)).mode).toBe("compact")
  }
})

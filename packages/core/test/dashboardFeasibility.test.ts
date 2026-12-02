import { expect, test } from "bun:test"
import {
  dashboardSidebarWidth,
  detailContentWidth,
  SIDEBAR_MIN_WIDTH,
} from "../src/dashboardLayout.ts"
import { layoutTaskWaves } from "../src/dashboardWaves.ts"
import type { WaveTask } from "../src/dashboardWaveTypes.ts"

const TERMINAL_CLIPPED = 24
const TERMINAL_NARROW = 40
const TERMINAL_DETAIL = 55
const TERMINAL_WIDE = 180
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

test("narrow terminals keep the minimum sidebar", () => {
  for (const terminal of [TERMINAL_NARROW, TERMINAL_DETAIL]) {
    expect(dashboardSidebarWidth(terminal)).toBe(SIDEBAR_MIN_WIDTH)
  }
})

test("four dependency waves force compact mode in both narrow detail viewports", () => {
  const tasks = chain(COMPACT_WAVES)
  expect(layoutTaskWaves(tasks, detailContentWidth(TERMINAL_WIDE)).mode).toBe("chart")
  for (const terminal of [TERMINAL_NARROW, TERMINAL_DETAIL]) {
    expect(layoutTaskWaves(tasks, detailContentWidth(terminal)).mode).toBe("compact")
  }
})

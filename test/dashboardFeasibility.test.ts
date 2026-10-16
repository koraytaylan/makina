import { expect, test } from "bun:test"
import { readFile } from "node:fs/promises"

const source = await readFile(new URL("../src/tuiDashboard.tsx", import.meta.url), "utf8")
const packet = await readFile(
  new URL(
    "../docs/plans/0001-dashboard-wave-chart/tasks/0102-pure-wave-layout.md",
    import.meta.url,
  ),
  "utf8",
)
const TERMINAL_NARROW = 40
const TERMINAL_CLIPPED = 24
const TERMINAL_DETAIL = 55
const DETAIL_TARGET = 24
const NARROW_CONTENT = 9
const COMPACT_WAVES = 4

function numeric(text: string, pattern: RegExp): number {
  const value = pattern.exec(text)?.[1]
  if (value === undefined) throw new Error(`Missing baseline geometry: ${pattern}`)
  return Number(value)
}

const sidebarMinimum = numeric(source, /const SIDEBAR_MIN_WIDTH = ([\d.]+)/u)
const sidebarMaximum = numeric(source, /const SIDEBAR_MAX_WIDTH = ([\d.]+)/u)
const sidebarRatio = numeric(source, /const SIDEBAR_WIDTH_RATIO = ([\d.]+)/u)
const actualSidebarMinimum = numeric(source, /minWidth=\{(\d+)\}/u)
const left = numeric(source, /paddingLeft=\{(\d+)\}/u)
const right = numeric(source, /paddingRight=\{(\d+)\}/u)
const label = numeric(packet, /LABEL_COLUMN_MIN = (\d+)/u)
const gutter = numeric(packet, /LABEL_GUTTER = (\d+)/u)
const wave = numeric(packet, /WAVE_COLUMN_MIN = (\d+)/u)

function contentWidth(terminal: number): number {
  return (
    terminal -
    Math.min(sidebarMaximum, Math.max(sidebarMinimum, Math.floor(terminal * sidebarRatio))) -
    left -
    right
  )
}

test("preserved sidebar and padding cannot expose detail in a 24-column terminal", () => {
  expect(actualSidebarMinimum).toBe(sidebarMinimum)
  expect(sidebarMinimum).toBeGreaterThan(TERMINAL_CLIPPED)
  expect(contentWidth(TERMINAL_CLIPPED)).toBeLessThanOrEqual(0)
})

test("a real 55-column terminal supplies the required 24-column detail viewport", () => {
  expect(contentWidth(TERMINAL_DETAIL)).toBe(DETAIL_TARGET)
  expect(contentWidth(TERMINAL_NARROW)).toBe(NARROW_CONTENT)
  expect(TERMINAL_DETAIL).toBe(DETAIL_TARGET + sidebarMinimum + left + right)
})

test("four dependency waves force compact mode in both feasible narrow detail viewports", () => {
  const threshold = label + gutter + COMPACT_WAVES * wave
  expect(contentWidth(TERMINAL_DETAIL)).toBeLessThan(threshold)
  expect(contentWidth(TERMINAL_NARROW)).toBeLessThan(threshold)
})

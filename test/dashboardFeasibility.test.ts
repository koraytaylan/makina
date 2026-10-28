import { expect, test } from "bun:test"
import { readFile } from "node:fs/promises"
import { dashboardSidebarWidth, detailContentWidth } from "../src/dashboardLayout.ts"

const dashboardSource = await readFile(
  new URL("../src/opencode/tuiDashboard.tsx", import.meta.url),
  "utf8",
)
const source = await readFile(new URL("../src/dashboardLayout.ts", import.meta.url), "utf8")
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
/** The detail scrollbox's vertical scrollbar column, shown whenever its content overflows. */
const SCROLLBAR_COLUMNS = 1

function numeric(text: string, pattern: RegExp): number {
  const value = pattern.exec(text)?.[1]
  if (value === undefined) throw new Error(`Missing baseline geometry: ${pattern}`)
  return Number(value)
}

const sidebarMinimum = numeric(source, /const SIDEBAR_MIN_WIDTH = ([\d.]+)/u)
const sidebarMaximum = numeric(source, /const SIDEBAR_MAX_WIDTH = ([\d.]+)/u)
const sidebarRatio = numeric(source, /const SIDEBAR_WIDTH_RATIO = ([\d.]+)/u)
const left = numeric(dashboardSource, /paddingLeft=\{(\d+)\}/u)
const right = numeric(dashboardSource, /paddingRight=\{(\d+)\}/u)
const label = numeric(packet, /LABEL_COLUMN_MIN = (\d+)/u)
const gutter = numeric(packet, /LABEL_GUTTER = (\d+)/u)
const wave = numeric(packet, /WAVE_COLUMN_MIN = (\d+)/u)

/** Detail viewport columns beside the sidebar and inside the pane's padding. */
function contentWidth(terminal: number): number {
  return (
    terminal -
    Math.min(sidebarMaximum, Math.max(sidebarMinimum, Math.floor(terminal * sidebarRatio))) -
    left -
    right
  )
}

test("preserved sidebar and padding cannot expose detail in a 24-column terminal", () => {
  expect(dashboardSidebarWidth(TERMINAL_DETAIL)).toBe(sidebarMinimum)
  expect(sidebarMinimum).toBeGreaterThan(TERMINAL_CLIPPED)
  expect(contentWidth(TERMINAL_CLIPPED)).toBeLessThanOrEqual(0)
  expect(dashboardSidebarWidth(TERMINAL_CLIPPED)).toBe(TERMINAL_CLIPPED)
  expect(detailContentWidth(TERMINAL_CLIPPED)).toBe(0)
})

test("the timeline is laid out one column inside the viewport to leave room for the scrollbar", () => {
  for (const terminal of [TERMINAL_NARROW, TERMINAL_DETAIL]) {
    expect(detailContentWidth(terminal)).toBe(contentWidth(terminal) - SCROLLBAR_COLUMNS)
  }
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

const wavesSource = await readFile(new URL("../src/dashboardWaves.ts", import.meta.url), "utf8")
const timelineDetailPacket = await readFile(
  new URL(
    "../docs/plans/0002-dashboard-timeline-page/tasks/0201-timeline-detail-page.md",
    import.meta.url,
  ),
  "utf8",
)
const timelineGroupingPacket = await readFile(
  new URL(
    "../docs/plans/0002-dashboard-timeline-page/tasks/0102-pure-timeline-grouping.md",
    import.meta.url,
  ),
  "utf8",
)

/** Read only anchored declarations in TypeScript fences, retaining quoted whitespace. */
function timelinePin(text: string, name: string): string {
  const declaration = new RegExp(`^const ${name} = "([^"\\r\\n]+)"[\\t ]*\\r?$`, "mu")
  for (const block of text.matchAll(/^```ts\r?\n[\s\S]*?^```[\t ]*\r?$/gmu)) {
    const value = declaration.exec(block[0])?.[1]
    if (value !== undefined) return value
  }
  throw new Error(`Missing Timeline pin: ${name}`)
}

const sidebarLabelMinimum = numeric(source, /^const SIDEBAR_LABEL_MIN_WIDTH = (\d+)$/mu)
const sidebarLabelPadding = numeric(source, /^const SIDEBAR_LABEL_PADDING = (\d+)$/mu)
const detailPadding = numeric(source, /^const DETAIL_PADDING = (\d+)$/mu)
const compactLabelLimit = numeric(wavesSource, /^const COMPACT_LABEL_LIMIT = (\d+)$/mu)
const timelineRowIndent = timelinePin(timelineDetailPacket, "TIMELINE_ROW_INDENT")
const timelineCollapsedMarker = timelinePin(timelineDetailPacket, "TIMELINE_GROUP_MARKER_COLLAPSED")
const timelineRowName = timelinePin(timelineDetailPacket, "TIMELINE_ROW_NAME")
const workstreamRowIndent = timelinePin(timelineDetailPacket, "WORKSTREAM_ROW_INDENT")
const timelineUngroupedLabel = timelinePin(timelineGroupingPacket, "TIMELINE_UNGROUPED_LABEL")
const MINIMUM_SIDEBAR_COLUMNS = 28
const MINIMUM_LABEL_COLUMNS = 12
const SIDEBAR_LABEL_PADDING_COLUMNS = 5
const SIDEBAR_LABEL_BUDGET_COLUMNS = 23
const TIMELINE_ROW_COLUMNS = 12
const FALLBACK_ROW_COLUMNS = 17
const WORKSTREAM_INDENT_COLUMNS = 4
const COMPACT_LABEL_COLUMNS = 26
const COMPACT_WORKSTREAM_ROW_COLUMNS = 30
const DETAIL_PADDING_COLUMNS = 4
const DETAIL_LEFT_PADDING_COLUMNS = 2
const DETAIL_RIGHT_PADDING_COLUMNS = 1
const MINIMAL_GROUP_HEADER_COLUMNS = 24
const DETAIL_TERMINAL_COLUMNS = 55
const timelineLabelBudget = Math.max(sidebarLabelMinimum, sidebarMinimum - sidebarLabelPadding)

test("Timeline sidebar row names fit the minimum-sidebar label budget", () => {
  expect(sidebarMinimum).toBe(MINIMUM_SIDEBAR_COLUMNS)
  expect(sidebarLabelMinimum).toBe(MINIMUM_LABEL_COLUMNS)
  expect(sidebarLabelPadding).toBe(SIDEBAR_LABEL_PADDING_COLUMNS)
  expect(timelineRowIndent).toBe("  ")
  expect(timelineCollapsedMarker).toBe("▸")
  expect(timelineRowName).toBe("Timeline")
  expect(workstreamRowIndent).toBe("    ")
  expect(timelineUngroupedLabel).toBe("No workstream")
  expect(timelineLabelBudget).toBe(SIDEBAR_LABEL_BUDGET_COLUMNS)

  const collapsedRow = `${timelineRowIndent}${timelineCollapsedMarker} ${timelineRowName}`
  const fallbackRow = workstreamRowIndent + timelineUngroupedLabel
  expect(collapsedRow.length).toBe(TIMELINE_ROW_COLUMNS)
  expect(fallbackRow.length).toBe(FALLBACK_ROW_COLUMNS)
  expect(collapsedRow.length).toBeLessThanOrEqual(timelineLabelBudget)
  expect(fallbackRow.length).toBeLessThanOrEqual(timelineLabelBudget)
})

test("Timeline workstream rows require truncation at the compact label limit", () => {
  expect(compactLabelLimit).toBe(COMPACT_LABEL_COLUMNS)
  expect(workstreamRowIndent.length).toBe(WORKSTREAM_INDENT_COLUMNS)
  expect(timelineLabelBudget).toBe(SIDEBAR_LABEL_BUDGET_COLUMNS)
  const boundaryRow = workstreamRowIndent + "A".repeat(compactLabelLimit)
  expect(boundaryRow.length).toBe(workstreamRowIndent.length + compactLabelLimit)
  expect(boundaryRow.length).toBe(COMPACT_WORKSTREAM_ROW_COLUMNS)
  expect(boundaryRow.length).toBeGreaterThan(timelineLabelBudget)
})

test("Timeline minimal group header fits the 55-column terminal detail viewport", () => {
  expect(TERMINAL_DETAIL).toBe(DETAIL_TERMINAL_COLUMNS)
  expect(sidebarMinimum).toBe(MINIMUM_SIDEBAR_COLUMNS)
  expect(detailPadding).toBe(DETAIL_PADDING_COLUMNS)
  expect(left).toBe(DETAIL_LEFT_PADDING_COLUMNS)
  expect(right).toBe(DETAIL_RIGHT_PADDING_COLUMNS)
  expect(detailPadding).toBe(left + right + SCROLLBAR_COLUMNS)
  const header = `▾ ${timelineUngroupedLabel} · 1 task`
  const detailWidth = contentWidth(TERMINAL_DETAIL)
  expect(header.length).toBe(MINIMAL_GROUP_HEADER_COLUMNS)
  expect(detailWidth).toBe(DETAIL_TARGET)
  expect(detailWidth).toBe(TERMINAL_DETAIL - sidebarMinimum - detailPadding + SCROLLBAR_COLUMNS)
  expect(header.length).toBeLessThanOrEqual(detailWidth)
})

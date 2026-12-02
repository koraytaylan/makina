import { describe, expect, test } from "bun:test"
import { displayWidth, truncateLabel } from "../src/dashboardWaveLabels.ts"
import { layoutTaskWaves, WAVE_STATUS_GLYPHS } from "../src/dashboardWaves.ts"
import type { TaskWaveView, WaveTask } from "../src/dashboardWaveTypes.ts"
import { IN_PROGRESS_KEY, IN_REVIEW_KEY } from "../src/externalKeys.ts"
import {
  bar,
  CHART_LABEL_GUTTER,
  COMPACT_WIDTH,
  chain,
  conservationObservations,
  DEEP_WAVE_COUNT,
  HEADER_SEPARATOR,
  LONG_TITLE_REPEATS,
  MIN_UNRESOLVED_LABEL,
  OVERWIDE_TITLE_LENGTH,
  STATUS_WIDTH,
  THREE_WAVE_THRESHOLD,
  TWO_DIGIT_THRESHOLD,
  TWO_DIGIT_WAVE_COUNT,
  task,
  UNRESOLVED_FIT_WIDTH,
  WIDE_WIDTH,
} from "./dashboardWavesFixtures.ts"

describe("chart-mode unresolved line width", () => {
  test("chart-mode unresolved lines fit the view width, cutting only the label", () => {
    const longTitle = "Long ".repeat(LONG_TITLE_REPEATS)
    const inputs = [
      task("ok"),
      task("bad", ["absent"]),
      task("long", ["absent"], longTitle),
      task("down", ["long"], longTitle),
    ]
    const view = layoutTaskWaves(inputs, UNRESOLVED_FIT_WIDTH)
    expect(view.mode).toBe("chart")
    for (const row of view.unresolved) {
      expect(displayWidth(row.line)).toBeLessThanOrEqual(UNRESOLVED_FIT_WIDTH)
      expect(row.label).not.toEndWith(" ")
      expect(row.line).toEndWith(" [○ todo]")
    }
    const lines = view.unresolved.map((row) => row.line)
    expect(lines[0]).toBe("! unknown-dependency · bad: bad [○ todo]")
    expect(lines[1]).toStartWith("! unknown-dependency · long: Long")
    expect(lines[1]).toContain("…")
    expect(displayWidth(lines[1] ?? "")).toBe(UNRESOLVED_FIT_WIDTH)
    expect(lines[2]).toStartWith("! upstream-unresolved · down: Long")
    expect(displayWidth(lines[2] ?? "")).toBe(UNRESOLVED_FIT_WIDTH)
    // Charted rows keep their padded label so every bar starts at its column.
    const [charted] = view.waves.flat()
    expect(charted?.label).toBe(
      `ok: ok${" ".repeat((charted?.barOffset ?? 0) - "ok: ok".length - CHART_LABEL_GUTTER)}`,
    )
    expect(conservationObservations(inputs, view)).not.toContain(false)
  })

  test("a reason prefix wider than the view keeps the minimum readable label", () => {
    const title = "L".repeat(OVERWIDE_TITLE_LENGTH)
    const view = layoutTaskWaves([task("ok"), task("long", ["absent"], title)], STATUS_WIDTH)
    expect(view.mode).toBe("chart")
    expect(view.unresolved.map((row) => row.line)).toEqual([
      `! unknown-dependency · ${truncateLabel(`long: ${title}`, MIN_UNRESOLVED_LABEL)} [○ todo]`,
    ])
  })
})

describe("wave strings and width policy", () => {
  test("maps exactly six statuses to literal glyphs, stages, and padded lines", () => {
    expect(WAVE_STATUS_GLYPHS).toEqual({
      todo: "░",
      [IN_PROGRESS_KEY]: "▓",
      [IN_REVIEW_KEY]: "▒",
      done: "█",
      failed: "×",
      unknown: "?",
    })
    const inputs: WaveTask[] = [
      { ...task("a", [], "A"), stage: "gate" },
      { ...task("b", [], "B"), status: "in_progress" },
      { ...task("c", [], "C"), status: "in_review" },
      { ...task("d", [], "D"), status: "done" },
      { ...task("e", [], "E"), status: "failed" },
      { ...task("f", [], "F"), status: "unknown", stage: "" },
    ]
    const view = layoutTaskWaves(inputs, STATUS_WIDTH)
    expect(view.header).toBe("             W1    ")
    expect(view.waves.flat().map(bar)).toEqual([
      "             ░░░░░░",
      "             ▓▓▓▓▓▓",
      "             ▒▒▒▒▒▒",
      "             ██████",
      "             ××××××",
      "             ??????",
    ])
    expect(view.waves.flat().map((row) => row.line)).toEqual([
      "W1 · a: A (gate)  [○ todo]",
      "W1 · b: B         [▶ processing]",
      "W1 · c: C         [◇ review]",
      "W1 · d: D         [✓ done]",
      "W1 · e: E         [✗ failed]",
      "W1 · f: F ()      [? unknown]",
    ])
    expect(conservationObservations(inputs, view)).not.toContain(false)
  })
})

describe("chart fit", () => {
  test("selects the exact fit threshold and floors fractional widths", () => {
    const chart = layoutTaskWaves(chain, THREE_WAVE_THRESHOLD)
    expect(chart.mode).toBe("chart")
    expect(chart.header).toBe("             W1 W2 W3 ")
    expect(chart.waves.flat().map(bar)).toEqual([
      "             ░░░",
      "                ░░░",
      "                   ░░░",
    ])
    expect(layoutTaskWaves(chain, THREE_WAVE_THRESHOLD - 1).mode).toBe("compact")
    const FractionalFit = 22.9
    const FractionalMiss = 21.9
    expect(layoutTaskWaves(chain, FractionalFit)).toEqual(chart)
    expect(layoutTaskWaves(chain, FractionalMiss)).toEqual(
      layoutTaskWaves(chain, THREE_WAVE_THRESHOLD - 1),
    )
  })
})

describe("multi-digit wave headers", () => {
  test("two-digit labels stay separated and start at their wave's bar column", () => {
    const inputs = Array.from({ length: TWO_DIGIT_WAVE_COUNT }, (_, index) => {
      let choice: string[]
      if (index === 0) {
        choice = []
      } else {
        choice = [`${index - 1}`]
      }
      return task(`${index}`, choice)
    })
    expect(layoutTaskWaves(inputs, TWO_DIGIT_THRESHOLD - 1).mode).toBe("compact")
    const view = layoutTaskWaves(inputs, TWO_DIGIT_THRESHOLD)
    expect(view.mode).toBe("chart")
    const labels = view.header.trim().split(HEADER_SEPARATOR)
    expect(labels).toEqual(Array.from({ length: TWO_DIGIT_WAVE_COUNT }, (_, i) => `W${i + 1}`))
    for (const [index, [row]] of view.waves.entries()) {
      expect(view.header.indexOf(`W${index + 1} `)).toBe(row?.barOffset ?? -1)
      expect(row?.glyphs).toHaveLength(`W${TWO_DIGIT_WAVE_COUNT} `.length)
    }
    expect(displayWidth(view.header)).toBe(TWO_DIGIT_THRESHOLD)
  })
})

describe("degenerate widths", () => {
  test("normalizes degenerate widths to an identical complete compact view", () => {
    const NegativeWidth = -20
    const SubunitWidth = 0.5
    const widths = [
      0,
      1,
      NegativeWidth,
      SubunitWidth,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
    ]
    const expected = layoutTaskWaves(chain, COMPACT_WIDTH)
    expect(expected.mode).toBe("compact")
    expect(expected.header).toBe("")
    expect(expected.waves.flat().map((row) => row.line)).toEqual([
      "W1 · a: a [○ todo]",
      "W2 · b: b [○ todo]",
      "W3 · c: c [○ todo]",
    ])
    expect(expected.waves.flat().map(bar)).toEqual(["", "", ""])
    for (const width of widths) {
      expect(layoutTaskWaves(chain, width)).toEqual(expected)
      expect(conservationObservations(chain, layoutTaskWaves(chain, width))).not.toContain(false)
    }
  })
})

describe("deep graph geometry", () => {
  test("falls back for twenty waves without truncating the graph", () => {
    const inputs = Array.from({ length: DEEP_WAVE_COUNT }, (_, index) => {
      let choice2: string[]
      if (index === 0) {
        choice2 = []
      } else {
        choice2 = [`${index - 1}`]
      }
      return task(`${index}`, choice2)
    })
    const view = layoutTaskWaves(inputs, WIDE_WIDTH)
    expect(view.mode).toBe("compact")
    expect(view.waves).toHaveLength(DEEP_WAVE_COUNT)
    expect(view.waves.at(-1)?.[0]?.line).toBe("W20 · 19: 19 [○ todo]")
    expect(view.header).toBe("")
    expect(conservationObservations(inputs, view)).not.toContain(false)
  })
})

describe("label geometry", () => {
  test("truncates long chart and compact labels with the same exact ellipsis", () => {
    const inputs = [task("id", [], "aaaaaaaaaaaaaaaaaaaaaaaaaa"), task("bad", ["missing"])]
    const compact = layoutTaskWaves(inputs, COMPACT_WIDTH)
    expect(compact.waves.flat().map((row) => row.line)).toEqual([
      "W1 · id: aaaaaaaaaaaaaaaaaaaaa… [○ todo]",
    ])
    const chart = layoutTaskWaves(inputs, STATUS_WIDTH)
    expect(chart.waves.flat().map((row) => row.line)).toEqual(["W1 · id: aaaaaaa… [○ todo]"])
    expect(chart.unresolved.map((row) => row.line)).toEqual([
      "! unknown-dependency · bad: bad [○ todo]",
    ])
  })
})

describe("empty input", () => {
  test("returns the exact empty view at every width without a message", () => {
    const expected: TaskWaveView = {
      mode: "compact",
      header: "",
      waves: [],
      unresolved: [],
    }
    for (const width of [COMPACT_WIDTH, WIDE_WIDTH, Number.NaN]) {
      const view: TaskWaveView = layoutTaskWaves([], width)
      expect(view).toEqual(expected)
      expect(conservationObservations([], view)).not.toContain(false)
    }
  })
})

describe("purity and occurrence identity", () => {
  test("is repeatable and does not mutate frozen rows, dependencies, or input", () => {
    const inputs = [task("child", ["root"]), task("root"), task("bad", ["absent"])]
    const snapshot = structuredClone(inputs)
    for (const input of inputs) {
      Object.freeze(input.dependsOn)
      Object.freeze(input)
    }
    Object.freeze(inputs)
    const first = layoutTaskWaves(inputs, WIDE_WIDTH)
    expect(layoutTaskWaves(inputs, WIDE_WIDTH)).toEqual(first)
    layoutTaskWaves([task("other", ["other"])], COMPACT_WIDTH)
    expect(layoutTaskWaves(inputs, WIDE_WIDTH)).toEqual(first)
    expect(inputs).toEqual(snapshot)
    expect(conservationObservations(inputs, first)).not.toContain(false)
  })

  test("retains repeated occurrences even when the identical object is supplied twice", () => {
    const same = task("same")
    const inputs = [same, same]
    const view = layoutTaskWaves(inputs, COMPACT_WIDTH)
    expect(view.unresolved.map((row) => row.reasons)).toEqual([["duplicate-id"], ["duplicate-id"]])
    expect(conservationObservations(inputs, view)).not.toContain(false)
  })
})

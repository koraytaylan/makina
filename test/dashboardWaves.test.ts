import { describe, expect, test } from "bun:test"
import { readFile } from "node:fs/promises"
import type { DashboardTask } from "../src/dashboard.ts"
import {
  chartBarTail,
  displayWidth,
  layoutTaskWaves,
  type TaskWaveView,
  timelineView,
  truncateLabel,
  UNRESOLVED_REASONS,
  type UnresolvedReason,
  WAVE_STATUS_GLYPHS,
  type WaveRow,
  type WaveTask,
} from "../src/dashboardWaves.ts"
import { IN_PROGRESS_KEY, IN_REVIEW_KEY } from "../src/externalKeys.ts"
import { required } from "./required.ts"

/** A chart row's absolute alignment spaces plus glyph run, empty for rows without a bar. */
const bar = (row: WaveRow) => {
  if (row.glyphs) {
    return " ".repeat(row.barOffset) + row.glyphs
  }
  return ""
}

const WIDE_WIDTH = 63
const COMPACT_WIDTH = 1
const THREE_WAVE_THRESHOLD = 22
const STATUS_WIDTH = 19
/** A chart width wide enough for a reason prefix, state suffix and a cut long title. */
const UNRESOLVED_FIT_WIDTH = 60
/** Repeats of a five-column word, far wider than any label column. */
const LONG_TITLE_REPEATS = 30
/** The chart's minimum label column, the floor for an unresolved row's label. */
const MIN_UNRESOLVED_LABEL = 12
/** A title wider than the minimum label column, so its cut is visible. */
const OVERWIDE_TITLE_LENGTH = 40
/** Columns between the chart label column and the first wave column. */
const CHART_LABEL_GUTTER = 1
const DEEP_WAVE_COUNT = 20
/** First wave count with two-digit labels, which need four-column waves. */
const TWO_DIGIT_WAVE_COUNT = 11
/** Label column, gutter and eleven four-column waves: 12 + 1 + 11 * 4. */
const TWO_DIGIT_THRESHOLD = 57
/** One or more spaces between header labels; every label must be followed by at least one. */
const HEADER_SEPARATOR = / +/u
const UNICODE_LIMIT = 3
const SHORT_LIMIT = 4
/** Internal resolver helpers the pinned single-call Timeline body must never use. */
const LAYOUT_RESOLVER_PATTERN = /\b(?:indexNodes|resolveNodes|assignWaves|displayRow)\s*\(/
/** Group-filtered projection calls the pinned Timeline body must never make. */
const TASK_FILTER_PATTERN = /tasks\.(?:filter|map)\s*\(/

function task(id: string, dependsOn: string[] = [], title = id): WaveTask {
  return { id, title, status: "todo", dependsOn }
}

function conservationObservations(tasks: readonly WaveTask[], view: TaskWaveView): boolean[] {
  const rows = [...view.waves.flat(), ...view.unresolved]
  const observations = [rows.length === tasks.length]
  for (const input of tasks) {
    const occurrences = tasks.filter((candidate) => candidate === input).length
    observations.push(rows.filter((row) => row.task === input).length === occurrences)
  }
  for (const row of rows) {
    observations.push((row.wave === undefined) === row.reasons.length > 0)
    const ordered = UNRESOLVED_REASONS.filter((reason) => row.reasons.includes(reason))
    observations.push(
      row.reasons.length === ordered.length &&
        row.reasons.every((reason, index) => reason === ordered[index]),
    )
  }
  return observations
}

const chain = [task("a"), task("b", ["a"]), task("c", ["b"])]
const expectedHeader = "                                             W1    W2    W3    "
const expectedChainBars = [
  "                                             ░░░░░░",
  "                                                   ░░░░░░",
  "                                                         ░░░░░░",
]
const expectedChainLabels = [
  "a: a                                        ",
  "b: b                                        ",
  "c: c                                        ",
]
const expectedChainLines = [
  "W1 · a: a                                         [○ todo]",
  "W2 · b: b                                         [○ todo]",
  "W3 · c: c                                         [○ todo]",
]

describe("dependency waves", () => {
  test("lays out the entire literal width-63 chain geometry", () => {
    const view = layoutTaskWaves(chain, WIDE_WIDTH)
    expect(view.mode).toBe("chart")
    expect(view.header).toBe(expectedHeader)
    expect(view.waves.map((wave) => wave.map((row) => row.task.id))).toEqual([["a"], ["b"], ["c"]])
    expect(view.waves.flat().map(bar)).toEqual(expectedChainBars)
    expect(view.waves.flat().map((row) => row.label)).toEqual(expectedChainLabels)
    expect(view.waves.flat().map((row) => row.line)).toEqual(expectedChainLines)
    expect(view.waves.flat().map((row) => row.wave)).toEqual([0, 1, 2])
    expect(view.unresolved).toEqual([])
    expect(conservationObservations(chain, view)).not.toContain(false)
  })

  test("uses the longest prerequisite chain and preserves parallel input order", () => {
    const inputs = [
      task("join", ["short", "long", "short"]),
      task("right", ["root"]),
      task("short"),
      task("long", ["right"]),
      task("root"),
      task("left", ["root"]),
    ]
    const view = layoutTaskWaves(inputs, WIDE_WIDTH)
    expect(view.waves.map((wave) => wave.map((row) => row.task.id))).toEqual([
      ["short", "root"],
      ["right", "left"],
      ["long"],
      ["join"],
    ])
    expect(view.header).toBe("                                       W1    W2    W3    W4    ")
    expect(conservationObservations(inputs, view)).not.toContain(false)
  })
})

describe("duplicate identifiers", () => {
  test("keeps duplicate objects visible and never selects an ambiguous target", () => {
    const first = task("same", [], "First")
    const second = task("same", [], "Second")
    const referencing = task("ref", ["same", "same"])
    const inputs = [first, referencing, second]
    const view = layoutTaskWaves(inputs, WIDE_WIDTH)
    expect(view.mode).toBe("compact")
    expect(view.waves).toEqual([])
    expect(view.unresolved.map((row) => row.reasons)).toEqual([
      ["duplicate-id"],
      ["ambiguous-dependency"],
      ["duplicate-id"],
    ])
    expect(view.unresolved.map((row) => row.line)).toEqual([
      "! duplicate-id · same: First [○ todo]",
      "! ambiguous-dependency · ref: ref [○ todo]",
      "! duplicate-id · same: Second [○ todo]",
    ])
    expect(view.unresolved.map(bar)).toEqual(["", "", ""])
    expect(conservationObservations(inputs, view)).not.toContain(false)
  })
})

describe("co-occurring failures", () => {
  test("collects all direct and transitive failures in the fixed reason order", () => {
    expect(UNRESOLVED_REASONS).toEqual([
      "duplicate-id",
      "unknown-dependency",
      "ambiguous-dependency",
      "cycle",
      "upstream-unresolved",
    ])
    const inputs = [
      task("dup", ["missing", "missing", "dup", "loop"]),
      task("dup"),
      task("loop", ["loop", "loop", "absent", "dup"]),
      task("down", ["loop", "missing", "dup", "loop"]),
      task("tail", ["down"]),
      task("ok"),
    ]
    const view = layoutTaskWaves(inputs, COMPACT_WIDTH)
    expect(view.unresolved.map((row) => row.reasons)).toEqual([
      ["duplicate-id", "unknown-dependency", "ambiguous-dependency", "upstream-unresolved"],
      ["duplicate-id"],
      ["unknown-dependency", "ambiguous-dependency", "cycle", "upstream-unresolved"],
      ["unknown-dependency", "ambiguous-dependency", "upstream-unresolved"],
      ["upstream-unresolved"],
    ])
    expect(view.unresolved.map((row) => row.line)).toEqual([
      "! duplicate-id, unknown-dependency, ambiguous-dependency, upstream-unresolved · dup: dup [○ todo]",
      "! duplicate-id · dup: dup [○ todo]",
      "! unknown-dependency, ambiguous-dependency, cycle, upstream-unresolved · loop: loop [○ todo]",
      "! unknown-dependency, ambiguous-dependency, upstream-unresolved · down: down [○ todo]",
      "! upstream-unresolved · tail: tail [○ todo]",
    ])
    expect(view.waves.flat().map((row) => row.line)).toEqual(["W1 · ok: ok [○ todo]"])
    expect(conservationObservations(inputs, view)).not.toContain(false)
  })
})

describe("cycle resolution", () => {
  test("marks both cycle members and only upstream blocking on dependents", () => {
    const inputs = [task("tail", ["a"]), task("a", ["b"]), task("b", ["a"])]
    const view = layoutTaskWaves(inputs, WIDE_WIDTH)
    expect(view.unresolved.map((row) => row.reasons)).toEqual([
      ["upstream-unresolved"],
      ["cycle", "upstream-unresolved"],
      ["cycle", "upstream-unresolved"],
    ])
    expect(view.unresolved.map((row) => row.line)).toEqual([
      "! upstream-unresolved · tail: tail [○ todo]",
      "! cycle, upstream-unresolved · a: a [○ todo]",
      "! cycle, upstream-unresolved · b: b [○ todo]",
    ])
    expect(view.header).toBe("")
    expect(conservationObservations(inputs, view)).not.toContain(false)
  })

  test("finds overlapping cycles regardless of dependency or traversal order", () => {
    const inputs = [task("a", ["b", "c"]), task("b", ["a"]), task("c", ["b"])]
    const expected: UnresolvedReason[] = ["cycle", "upstream-unresolved"]
    const reversedDependencies = [task("a", ["c", "b"]), task("b", ["a"]), task("c", ["b"])]
    for (const ordered of [inputs, [...inputs].reverse(), reversedDependencies]) {
      const view = layoutTaskWaves(ordered, WIDE_WIDTH)
      for (const row of view.unresolved) {
        expect(row.reasons).toEqual(expected)
      }
      expect(conservationObservations(ordered, view)).not.toContain(false)
    }
  })
})

describe("opaque and missing dependencies", () => {
  test("treats empty identifiers and dependency strings as opaque", () => {
    const inputs = [task("child", ["", ""]), task(""), task("missing", [" ", " "])]
    const view = layoutTaskWaves(inputs, COMPACT_WIDTH)
    expect(view.waves.map((wave) => wave.map((row) => row.line))).toEqual([
      ["W1 · :  [○ todo]"],
      ["W2 · child: child [○ todo]"],
    ])
    expect(view.unresolved.map((row) => row.line)).toEqual([
      "! unknown-dependency · missing: missing [○ todo]",
    ])
    expect(conservationObservations(inputs, view)).not.toContain(false)
  })

  test("preserves missing-target and upstream rows alongside resolved chart rows", () => {
    const inputs = [task("bad", ["absent"]), task("ok"), task("down", ["bad"])]
    const view = layoutTaskWaves(inputs, STATUS_WIDTH)
    expect(view.unresolved.map((row) => row.line)).toEqual([
      "! unknown-dependency · bad: bad [○ todo]",
      "! upstream-unresolved · down: down [○ todo]",
    ])
    expect(view.unresolved.map((row) => row.label)).toEqual(["bad: bad", "down: down"])
    expect(view.unresolved.map(bar)).toEqual(["", ""])
    expect(view.waves.flat().map((row) => row.line)).toEqual(["W1 · ok: ok       [○ todo]"])
    expect(conservationObservations(inputs, view)).not.toContain(false)
  })
})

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

describe("truncateLabel", () => {
  test("keeps labels at the limit and uses the exact ellipsis past it", () => {
    expect(truncateLabel("abcd", SHORT_LIMIT)).toBe("abcd")
    expect(truncateLabel("abcde", SHORT_LIMIT)).toBe("abc…")
    expect(truncateLabel("", SHORT_LIMIT)).toBe("")
    expect(truncateLabel("ab", COMPACT_WIDTH)).toBe("…")
  })

  test("measures terminal display columns and cuts on grapheme boundaries", () => {
    expect(truncateLabel("A😀B", UNICODE_LIMIT + 1)).toBe("A😀B")
    expect(truncateLabel("A😀B", UNICODE_LIMIT)).toBe("A…")
    expect(truncateLabel("漢字漢字", UNICODE_LIMIT + 2)).toBe("漢字…")
    expect(truncateLabel("e\u0301e\u0301e\u0301e\u0301", UNICODE_LIMIT)).toBe("e\u0301e\u0301…")
    expect(truncateLabel("👍🏽👍🏽", UNICODE_LIMIT)).toBe("👍🏽…")
    for (const value of ["漢字漢字", "A😀BC", "😀😀😀😀"]) {
      expect(displayWidth(truncateLabel(value, UNICODE_LIMIT))).toBeLessThanOrEqual(UNICODE_LIMIT)
    }
  })

  test("returns nothing for a nonpositive limit", () => {
    expect(truncateLabel("abc", 0)).toBe("")
    expect(truncateLabel("abc", -1)).toBe("")
  })
})

function streamed(id: string, workstream: string, dependsOn: string[] = []): WaveTask {
  return { ...task(id, dependsOn), workstream }
}

function rowDisplay(row: WaveRow) {
  return {
    wave: row.wave,
    reasons: row.reasons,
    label: row.label,
    bar: bar(row),
    line: row.line,
  }
}

/** Collision-free workstream identity of one row, matching the pinned fallback policy. */
function workstreamIdentityKey(workstream: string | undefined): string {
  if (workstream === undefined || workstream.trim() === "") {
    return JSON.stringify({ ungrouped: true })
  }
  return JSON.stringify({ workstream })
}

/** Whole-plan layout versus partitioned-view agreement observations at one width. */
function timelinePartitionObservations(inputs: readonly WaveTask[], width: number): boolean[] {
  const layout = layoutTaskWaves(inputs, width)
  const view = timelineView(inputs, width)
  const ordered = [...layout.waves.flat(), ...layout.unresolved]
  const observations = [view.mode === layout.mode, view.header === layout.header]
  for (const group of view.groups) {
    const expected = ordered.filter(
      (row) => workstreamIdentityKey(row.task.workstream) === group.key,
    )
    observations.push(Bun.deepEquals(group.rows.map(rowDisplay), expected.map(rowDisplay)))
    for (const [index, row] of group.rows.entries()) {
      observations.push(row.task === expected[index]?.task)
    }
  }
  return observations
}

describe("timelineView", () => {
  test("preserves whole-plan geometry and rows before grouping", () => {
    const inputs = [
      streamed("join", "B", ["short", "long"]),
      streamed("right", "a", ["root"]),
      streamed("short", "B"),
      streamed("long", "B", ["right"]),
      streamed("root", "a"),
      streamed("left", "B", ["root"]),
      streamed("dup", "a"),
      streamed("dup", "B"),
      streamed("ambiguous", "a", ["dup", "missing"]),
      streamed("cycle-a", "a", ["cycle-b"]),
      streamed("cycle-b", "B", ["cycle-a"]),
      streamed("blocked", "tail", ["cycle-a"]),
    ]
    for (const width of [WIDE_WIDTH, COMPACT_WIDTH]) {
      expect(timelinePartitionObservations(inputs, width)).not.toContain(false)
      const layout = layoutTaskWaves(inputs, width)
      expect(layout.waves.map((rows) => rows.map((row) => row.task.id))).toEqual([
        ["short", "root"],
        ["right", "left"],
        ["long"],
        ["join"],
      ])
      expect(new Set(layout.unresolved.flatMap((row) => row.reasons))).toEqual(
        new Set(UNRESOLVED_REASONS),
      )
      const changed: WaveTask[] = inputs.map((input) => ({ ...input, workstream: "only" }))
      const changedRows = timelineView(changed, width).groups.flatMap((group) => group.rows)
      expect(changedRows.map(rowDisplay)).toEqual(
        [...layout.waves.flat(), ...layout.unresolved].map(rowDisplay),
      )
      const ordered = [...layout.waves.flat(), ...layout.unresolved]
      for (const [index, row] of changedRows.entries()) {
        expect(changed.find((input) => input === row.task)).toBe(row.task)
        expect(row.task.id).toBe(ordered[index]?.task.id)
      }
    }
  })
})

describe("timelineView", () => {
  test("uses one whole-plan layout call before partitioning", async () => {
    const source = await readFile(new URL("../src/dashboardWaves.ts", import.meta.url), "utf8")
    const signature =
      "function timelineView<T extends WaveTask>(tasks: readonly T[], width: number): TimelineView<T> {"
    const DeclarationParts = 2
    expect(source.split(signature)).toHaveLength(DeclarationParts)
    const body = source.slice(source.indexOf(signature) + signature.length)
    expect(body.match(/layoutTaskWaves\s*\(/g)).toEqual(["layoutTaskWaves("])
    expect(body.trimStart().startsWith("const view = layoutTaskWaves(tasks, width)")).toBe(true)
    expect(body.indexOf("layoutTaskWaves(tasks, width)")).toBeLessThan(body.indexOf("new Map"))
    expect(body).toContain("[...view.waves.flat(), ...view.unresolved]")
    expect(body).not.toMatch(LAYOUT_RESOLVER_PATTERN)
    expect(body).not.toMatch(TASK_FILTER_PATTERN)
  })
})

describe("timelineView", () => {
  test("orders verbatim groups with a collision-free fallback last", () => {
    const inputs = [
      streamed("a", "a"),
      streamed("B", "B"),
      streamed("spaced", " a"),
      streamed("named", "ungrouped"),
      streamed("json", '{"ungrouped":true}'),
      task("absent"),
      streamed("empty", ""),
      streamed("blank", " \t\n"),
    ]
    const view = timelineView(inputs, WIDE_WIDTH)
    const names = [" a", "B", "a", "ungrouped", '{"ungrouped":true}']
    const fallbackKey = JSON.stringify({ ungrouped: true })
    expect(view.grouped).toBe(true)
    expect(view.groups.map((group) => group.key)).toEqual([
      ...names.map((workstream) => JSON.stringify({ workstream })),
      fallbackKey,
    ])
    expect(view.groups.map((group) => group.label)).toEqual([...names, "No workstream"])
    expect(new Set(view.groups.map((group) => group.key)).size).toBe(view.groups.length)
    expect(view.groups.map((group) => group.rows.map((row) => row.task.id))).toEqual([
      ["spaced"],
      ["B"],
      ["a"],
      ["named"],
      ["json"],
      ["absent", "empty", "blank"],
    ])
    expect(timelinePartitionObservations(inputs, WIDE_WIDTH)).not.toContain(false)
    const namedOnly = timelineView(
      inputs.filter((input) => input.workstream?.trim()),
      WIDE_WIDTH,
    )
    expect(namedOnly.groups.map((group) => group.label)).toEqual(names)
    expect(namedOnly.groups.some((group) => group.key === fallbackKey)).toBe(false)
  })
})

describe("timelineView", () => {
  test("conserves every resolved and unresolved occurrence", () => {
    const repeated = streamed("repeated", "repeat")
    const inputs = [
      streamed("same", "A"),
      streamed("same", "B"),
      repeated,
      streamed("child", "children", ["root"]),
      streamed("bad", "unresolved", ["missing"]),
      repeated,
      task("root"),
    ]
    const view = timelineView(inputs, WIDE_WIDTH)
    const rows = view.groups.flatMap((group) => group.rows)
    expect(rows).toHaveLength(inputs.length)
    expect(new Set(rows).size).toBe(inputs.length)
    for (const input of inputs) {
      expect(rows.filter((row) => row.task === input)).toHaveLength(
        inputs.filter((candidate) => candidate === input).length,
      )
    }
    expect(timelinePartitionObservations(inputs, WIDE_WIDTH)).not.toContain(false)
    const unnamed = [task("child", ["root"]), task("bad", ["missing"]), task("root")]
    const flat = timelineView(unnamed, WIDE_WIDTH)
    const layout = layoutTaskWaves(unnamed, WIDE_WIDTH)
    expect(flat.grouped).toBe(false)
    expect(flat.groups).toHaveLength(1)
    expect(flat.groups[0]?.key).toBe(JSON.stringify({ ungrouped: true }))
    expect(flat.groups[0]?.label).toBe("No workstream")
    expect(flat.groups[0]?.rows).toEqual([...layout.waves.flat(), ...layout.unresolved])
    expect(timelinePartitionObservations(unnamed, WIDE_WIDTH)).not.toContain(false)
  })
})

describe("timelineView", () => {
  test("truncates named labels at 26 display columns", () => {
    const LabelLimit = 26
    const prefix = `${"😀".repeat((LabelLimit - 2) / 2)}x`
    const atLimit = `${prefix}A`
    const overLimit = `${prefix}AB`
    const colliding = `${prefix}AC`
    const names = [atLimit, overLimit, colliding]
    const view = timelineView(
      names.map((name) => streamed(name, name)),
      WIDE_WIDTH,
    )
    expect(view.groups.map((group) => group.label)).toEqual([atLimit, `${prefix}…`, `${prefix}…`])
    expect(view.groups.map((group) => displayWidth(group.label))).toEqual(
      names.map(() => LabelLimit),
    )
    expect(view.groups.map((group) => group.key)).toEqual(
      names.map((workstream) => JSON.stringify({ workstream })),
    )
    expect(new Set(view.groups.map((group) => group.key)).size).toBe(names.length)
  })

  test("returns exact empty output and Timeline subtitles", () => {
    for (const width of [
      COMPACT_WIDTH,
      WIDE_WIDTH,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
    ]) {
      expect(timelineView([], width)).toEqual({
        mode: "compact",
        subtitle: "",
        header: "",
        grouped: false,
        groups: [],
      })
      for (const inputs of [chain, [streamed("bad", "blocked", ["missing"])]]) {
        const view = timelineView(inputs, width)
        expect(view.subtitle).toBe("Timeline — logical order, not elapsed time")
        expect(view.header).toBe(layoutTaskWaves(inputs, width).header)
        if (view.mode === "compact") {
          expect(view.header).toBe("")
        }
      }
    }
  })
})

describe("timelineView", () => {
  test("is deterministic without mutating inputs", () => {
    const inputs = [streamed("a", "B"), streamed("b", "a", ["a"]), task("c", ["b"])]
    const snapshot = structuredClone(inputs)
    for (const input of inputs) {
      Object.freeze(input.dependsOn)
      Object.freeze(input)
    }
    Object.freeze(inputs)
    const first = timelineView(inputs, WIDE_WIDTH)
    expect(timelineView(inputs, WIDE_WIDTH)).toEqual(first)
    timelineView([streamed("other", "unrelated", ["other"])], COMPACT_WIDTH)
    expect(timelineView(inputs, WIDE_WIDTH)).toEqual(first)
    expect(inputs).toEqual(snapshot)
    const FractionalFit = 22.9
    const FractionalMiss = 21.9
    expect(timelineView(inputs, THREE_WAVE_THRESHOLD).mode).toBe("chart")
    expect(timelineView(inputs, THREE_WAVE_THRESHOLD - 1).mode).toBe("compact")
    expect(timelineView(inputs, FractionalFit)).toEqual(timelineView(inputs, THREE_WAVE_THRESHOLD))
    expect(timelineView(inputs, FractionalMiss)).toEqual(
      timelineView(inputs, THREE_WAVE_THRESHOLD - 1),
    )
    const NegativeWidth = -20
    const SubunitWidth = 0.5
    for (const width of [
      0,
      NegativeWidth,
      SubunitWidth,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
    ]) {
      expect(timelineView(inputs, width)).toEqual(timelineView(inputs, COMPACT_WIDTH))
    }
  })
})

describe("timelineView", () => {
  test("accepts existing WaveTask and DashboardTask shapes without casts", () => {
    const existing: WaveTask = task("existing")
    const loaded: DashboardTask = {
      filePath: "tasks/0101-loaded.md",
      id: "loaded",
      title: "Loaded task",
      status: "unknown",
      stage: "gate",
      dependsOn: ["existing"],
      workstream: " raw ",
    }
    const compatible: WaveTask = loaded
    expect(compatible).toBe(loaded)
    const view = timelineView([existing, loaded], WIDE_WIDTH)
    expect(view.groups.map((group) => group.label)).toEqual([" raw ", "No workstream"])
    expect(view.groups[0]?.rows[0]?.task).toBe(loaded)
    expect(view.groups.at(-1)?.rows[0]?.task).toBe(existing)
    const fallback = timelineView([existing], COMPACT_WIDTH)
    expect(fallback.grouped).toBe(false)
    expect(fallback.groups).toHaveLength(1)
    expect(fallback.groups[0]?.label).toBe("No workstream")
    expect(fallback.groups[0]?.rows[0]?.task).toBe(existing)
  })
})

describe("wide-character chart rows", () => {
  const ChartWidth = 60
  const titles = [
    "plain",
    "漢字 title",
    "漢字".repeat(ChartWidth),
    "😀 emoji",
    "😀".repeat(ChartWidth),
  ]

  test("render every row at exactly the layout width with the full glyph run", () => {
    const inputs = titles.map((title, index) => {
      let choice3: string[]
      if (index) {
        choice3 = ["t0"]
      } else {
        choice3 = []
      }
      return task(`t${index}`, choice3, title)
    })
    const view = layoutTaskWaves(inputs, ChartWidth)
    expect(view.mode).toBe("chart")
    for (const row of view.waves.flat()) {
      const labelWidth = displayWidth(view.header) - displayWidth(view.header.trimStart())
      expect(displayWidth(row.label)).toBe(labelWidth - 1)
      const rendered = row.label + chartBarTail(row)
      expect(displayWidth(rendered)).toBe(row.barOffset + row.glyphs.length)
      expect(rendered.endsWith(row.glyphs)).toBe(true)
    }
    const last = required(view.waves.at(-1), "view waves at 1")
    expect(last.every((row) => displayWidth(row.label + chartBarTail(row)) === ChartWidth)).toBe(
      true,
    )
  })

  test("rows without a bar have no tail", () => {
    const view = layoutTaskWaves([task("x", ["missing"], "漢字")], ChartWidth)
    const row = required(view.unresolved[0], "view unresolved 0")
    expect([row.barOffset, row.glyphs, chartBarTail(row)]).toEqual([0, "", ""])
  })
})

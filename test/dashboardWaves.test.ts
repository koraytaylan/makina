import { describe, expect, test } from "bun:test"
import {
  layoutTaskWaves,
  type TaskWaveView,
  truncateLabel,
  UNRESOLVED_REASONS,
  type UnresolvedReason,
  WAVE_STATUS_GLYPHS,
  type WaveTask,
} from "../src/dashboardWaves.ts"

const WIDE_WIDTH = 63
const COMPACT_WIDTH = 1
const THREE_WAVE_THRESHOLD = 22
const STATUS_WIDTH = 19
const DEEP_WAVE_COUNT = 20
const UNICODE_LIMIT = 3
const SHORT_LIMIT = 4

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
  "W1 · a: a                                         [todo]",
  "W2 · b: b                                         [todo]",
  "W3 · c: c                                         [todo]",
]

describe("dependency waves", () => {
  test("lays out the entire literal width-63 chain geometry", () => {
    const view = layoutTaskWaves(chain, WIDE_WIDTH)
    expect(view.mode).toBe("chart")
    expect(view.subtitle).toBe("Dependency waves — logical order, not elapsed time")
    expect(view.header).toBe(expectedHeader)
    expect(view.waves.map((wave) => wave.map((row) => row.task.id))).toEqual([["a"], ["b"], ["c"]])
    expect(view.waves.flat().map((row) => row.bar)).toEqual(expectedChainBars)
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
      "! duplicate-id · same: First [todo]",
      "! ambiguous-dependency · ref: ref [todo]",
      "! duplicate-id · same: Second [todo]",
    ])
    expect(view.unresolved.map((row) => row.bar)).toEqual(["", "", ""])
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
      "! duplicate-id, unknown-dependency, ambiguous-dependency, upstream-unresolved · dup: dup [todo]",
      "! duplicate-id · dup: dup [todo]",
      "! unknown-dependency, ambiguous-dependency, cycle, upstream-unresolved · loop: loop [todo]",
      "! unknown-dependency, ambiguous-dependency, upstream-unresolved · down: down [todo]",
      "! upstream-unresolved · tail: tail [todo]",
    ])
    expect(view.waves.flat().map((row) => row.line)).toEqual(["W1 · ok: ok [todo]"])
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
      "! upstream-unresolved · tail: tail [todo]",
      "! cycle, upstream-unresolved · a: a [todo]",
      "! cycle, upstream-unresolved · b: b [todo]",
    ])
    expect(view.subtitle).toBe("")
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
      ["W1 · :  [todo]"],
      ["W2 · child: child [todo]"],
    ])
    expect(view.unresolved.map((row) => row.line)).toEqual([
      "! unknown-dependency · missing: missing [todo]",
    ])
    expect(conservationObservations(inputs, view)).not.toContain(false)
  })

  test("preserves missing-target and upstream rows alongside resolved chart rows", () => {
    const inputs = [task("bad", ["absent"]), task("ok"), task("down", ["bad"])]
    const view = layoutTaskWaves(inputs, STATUS_WIDTH)
    expect(view.unresolved.map((row) => row.line)).toEqual([
      "! unknown-dependency · bad: bad     [todo]",
      "! upstream-unresolved · down: down   [todo]",
    ])
    expect(view.unresolved.map((row) => row.bar)).toEqual(["", ""])
    expect(view.waves.flat().map((row) => row.line)).toEqual(["W1 · ok: ok       [todo]"])
    expect(conservationObservations(inputs, view)).not.toContain(false)
  })
})

describe("wave strings and width policy", () => {
  test("maps exactly six statuses to literal glyphs, stages, and padded lines", () => {
    expect(WAVE_STATUS_GLYPHS).toEqual({
      todo: "░",
      in_progress: "▓",
      in_review: "▒",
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
    expect(view.waves.flat().map((row) => row.bar)).toEqual([
      "             ░░░░░░",
      "             ▓▓▓▓▓▓",
      "             ▒▒▒▒▒▒",
      "             ██████",
      "             ××××××",
      "             ??????",
    ])
    expect(view.waves.flat().map((row) => row.line)).toEqual([
      "W1 · a: A (gate)  [todo]",
      "W1 · b: B         [in_progress]",
      "W1 · c: C         [in_review]",
      "W1 · d: D         [done]",
      "W1 · e: E         [failed]",
      "W1 · f: F ()      [unknown]",
    ])
    expect(conservationObservations(inputs, view)).not.toContain(false)
  })
})

describe("chart fit", () => {
  test("selects the exact fit threshold and floors fractional widths", () => {
    const chart = layoutTaskWaves(chain, THREE_WAVE_THRESHOLD)
    expect(chart.mode).toBe("chart")
    expect(chart.header).toBe("             W1 W2 W3 ")
    expect(chart.waves.flat().map((row) => row.bar)).toEqual([
      "             ░░░",
      "                ░░░",
      "                   ░░░",
    ])
    expect(layoutTaskWaves(chain, THREE_WAVE_THRESHOLD - 1).mode).toBe("compact")
    const FRACTIONAL_FIT = 22.9
    const FRACTIONAL_MISS = 21.9
    expect(layoutTaskWaves(chain, FRACTIONAL_FIT)).toEqual(chart)
    expect(layoutTaskWaves(chain, FRACTIONAL_MISS)).toEqual(
      layoutTaskWaves(chain, THREE_WAVE_THRESHOLD - 1),
    )
  })
})

describe("degenerate widths", () => {
  test("normalizes degenerate widths to an identical complete compact view", () => {
    const NEGATIVE_WIDTH = -20
    const SUBUNIT_WIDTH = 0.5
    const widths = [0, 1, NEGATIVE_WIDTH, SUBUNIT_WIDTH, Number.NaN, Infinity, -Infinity]
    const expected = layoutTaskWaves(chain, COMPACT_WIDTH)
    expect(expected.mode).toBe("compact")
    expect(expected.header).toBe("")
    expect(expected.subtitle).toBe("")
    expect(expected.waves.flat().map((row) => row.line)).toEqual([
      "W1 · a: a [todo]",
      "W2 · b: b [todo]",
      "W3 · c: c [todo]",
    ])
    expect(expected.waves.flat().map((row) => row.bar)).toEqual(["", "", ""])
    for (const width of widths) {
      expect(layoutTaskWaves(chain, width)).toEqual(expected)
      expect(conservationObservations(chain, layoutTaskWaves(chain, width))).not.toContain(false)
    }
  })
})

describe("deep graph geometry", () => {
  test("falls back for twenty waves without truncating the graph", () => {
    const inputs = Array.from({ length: DEEP_WAVE_COUNT }, (_, index) =>
      task(`${index}`, index === 0 ? [] : [`${index - 1}`]),
    )
    const view = layoutTaskWaves(inputs, WIDE_WIDTH)
    expect(view.mode).toBe("compact")
    expect(view.waves).toHaveLength(DEEP_WAVE_COUNT)
    expect(view.waves.at(-1)?.[0]?.line).toBe("W20 · 19: 19 [todo]")
    expect(view.header).toBe("")
    expect(conservationObservations(inputs, view)).not.toContain(false)
  })
})

describe("label geometry", () => {
  test("truncates long chart and compact labels with the same exact ellipsis", () => {
    const inputs = [task("id", [], "aaaaaaaaaaaaaaaaaaaaaaaaaa"), task("bad", ["missing"])]
    const compact = layoutTaskWaves(inputs, COMPACT_WIDTH)
    expect(compact.waves.flat().map((row) => row.line)).toEqual([
      "W1 · id: aaaaaaaaaaaaaaaaaaaaa… [todo]",
    ])
    const chart = layoutTaskWaves(inputs, STATUS_WIDTH)
    expect(chart.waves.flat().map((row) => row.line)).toEqual(["W1 · id: aaaaaaa… [todo]"])
    expect(chart.unresolved.map((row) => row.line)).toEqual([
      "! unknown-dependency · bad: bad     [todo]",
    ])
  })
})

describe("empty input", () => {
  test("returns the exact empty view at every width without a message", () => {
    const expected: TaskWaveView = {
      mode: "compact",
      subtitle: "",
      header: "",
      waves: [],
      unresolved: [],
    }
    for (const width of [COMPACT_WIDTH, WIDE_WIDTH, Number.NaN]) {
      const view = layoutTaskWaves([], width)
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

  test("counts supplementary Unicode code points rather than UTF-16 units", () => {
    expect(truncateLabel("A😀B", UNICODE_LIMIT)).toBe("A😀B")
    expect(truncateLabel("A😀BC", UNICODE_LIMIT)).toBe("A😀…")
    expect(truncateLabel("😀😀😀😀", UNICODE_LIMIT)).toBe("😀😀…")
  })
})

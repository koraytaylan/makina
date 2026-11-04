import { describe, expect, test } from "bun:test"
import { layoutTaskWaves } from "../src/dashboardWaves.ts"
import type { UnresolvedReason } from "../src/dashboardWaveTypes.ts"
import { UNRESOLVED_REASONS } from "../src/dashboardWaveTypes.ts"
import {
  bar,
  COMPACT_WIDTH,
  chain,
  conservationObservations,
  expectedChainBars,
  expectedChainLabels,
  expectedChainLines,
  expectedHeader,
  STATUS_WIDTH,
  task,
  WIDE_WIDTH,
} from "./dashboardWavesFixtures.ts"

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

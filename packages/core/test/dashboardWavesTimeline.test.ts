import { describe, expect, test } from "bun:test"
import type { DashboardTask } from "../src/dashboardTypes.ts"
import { displayWidth } from "../src/dashboardWaveLabels.ts"
import { layoutTaskWaves, timelineView } from "../src/dashboardWaves.ts"
import type { WaveTask } from "../src/dashboardWaveTypes.ts"
import { UNRESOLVED_REASONS } from "../src/dashboardWaveTypes.ts"
import {
  COMPACT_WIDTH,
  chain,
  rowDisplay,
  streamed,
  THREE_WAVE_THRESHOLD,
  task,
  timelinePartitionObservations,
  WIDE_WIDTH,
} from "./dashboardWavesFixtures.ts"

describe("timelineView whole-plan geometry", () => {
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

describe("timelineView single layout call", () => {
  test("partitions one whole-plan layout, so a dependency in another workstream keeps its wave", () => {
    const inputs = [
      streamed("root", "a"),
      streamed("middle", "b", ["root"]),
      streamed("leaf", "a", ["middle"]),
    ]
    const layout = layoutTaskWaves(inputs, WIDE_WIDTH)
    const view = timelineView(inputs, WIDE_WIDTH)
    // A layout of workstream a alone would leave leaf unresolved, its dependency missing.
    const waves = view.groups.map((group) => group.rows.map((row) => [row.task.id, row.wave]))
    expect(waves).toEqual([
      [
        ["root", 0],
        ["leaf", 2],
      ],
      [["middle", 1]],
    ])
    const byTask = new Map(view.groups.flatMap((group) => group.rows).map((row) => [row.task, row]))
    const whole = [...layout.waves.flat(), ...layout.unresolved]
    expect(whole.map((row) => rowDisplay(byTask.get(row.task) ?? row))).toEqual(
      whole.map(rowDisplay),
    )
    expect(byTask.size).toBe(inputs.length)
    expect([view.mode, view.header]).toEqual([layout.mode, layout.header])
  })
})

describe("timelineView group order", () => {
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

describe("timelineView occurrence conservation", () => {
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

describe("timelineView labels and empty output", () => {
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
        // A compact view carries no header; a wide one may.
        expect(view.mode === "compact" && view.header !== "").toBe(false)
      }
    }
  })
})

describe("timelineView determinism", () => {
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

describe("timelineView input shapes", () => {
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

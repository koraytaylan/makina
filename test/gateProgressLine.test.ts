import { expect, test } from "bun:test"
import { gateProgressLine } from "../src/gateRun.ts"

test("a gate's start line becomes a running line naming the gate", () => {
  expect(gateProgressLine("gate 'install-wasm32-target': started in /tmp/scratch/lifecycle")).toBe(
    "Gate install-wasm32-target: running",
  )
})

test("a passing gate's exit line becomes a passed line with its duration", () => {
  expect(gateProgressLine("gate 'joint-harness-compiles': exit 0 after 7327 ms")).toBe(
    "Gate joint-harness-compiles: passed in 7327 ms",
  )
})

test("a failing gate's exit line names its exit code", () => {
  expect(gateProgressLine("gate 'routes-baseline': exit 2 after 1 ms")).toBe(
    "Gate routes-baseline: failed (exit 2) after 1 ms",
  )
})

test("a gate name with a path keeps its full name", () => {
  expect(
    gateProgressLine(
      "gate '$integration/0020-joint-constraints/joint-baseline-frozen': exit 0 after 3 ms",
    ),
  ).toBe("Gate $integration/0020-joint-constraints/joint-baseline-frozen: passed in 3 ms")
})

test("any other log line produces no progress line", () => {
  expect(gateProgressLine("approval proof 1/4: 0020-do-sqlite-storage-seam")).toBeUndefined()
  expect(gateProgressLine("gate 'x': exit 0 after 3 ms and more")).toBeUndefined()
})

import { expect, test } from "bun:test"
import process from "node:process"
import { gateBlocker, runGates } from "../src/gates.ts"

const SHORT_GATE_TIMEOUT_MS = 30

test("ordered gates stop at the first failure and expose timing diagnostics", async () => {
  const log: string[] = []
  const results = await runGates(
    [
      { name: "first", command: "true" },
      { name: "baseline", command: "echo baseline-defect; exit 1" },
      { name: "unneeded", command: "echo should-not-run" },
    ],
    process.cwd(),
    (message) => log.push(message),
  )
  expect(results.map((result) => result.passed)).toEqual([true, false])
  expect(log).toContainEqual(expect.stringContaining("gate 'baseline': started"))
  expect(log).toContainEqual(expect.stringContaining("gate 'baseline': exit 1 after"))
  expect(log.some((message) => message.includes("unneeded"))).toBe(false)
  const failure = results.find((result) => !result.passed)
  expect(gateBlocker(results)).toBeUndefined()
  expect(gateBlocker(results, failure?.fingerprint)).toContain("Repeated identical gate failure")
  expect(gateBlocker(results, "different-failure")).toBeUndefined()
})

test("gate progress reports each ordered gate before it runs", async () => {
  const seen: Array<[number, number, string]> = []
  const results = await runGates(
    [
      { name: "first", command: "true" },
      { name: "second", command: "true" },
    ],
    process.cwd(),
    () => undefined,
    { onProgress: (progress) => seen.push([progress.index, progress.total, progress.gate.name]) },
  )
  expect(results.every((result) => result.passed)).toBe(true)
  expect(seen).toEqual([
    [1, 2, "first"],
    [2, 2, "second"],
  ])
})

test("gate timeout is terminal evidence rather than an implementation retry", async () => {
  const results = await runGates(
    [{ name: "hung", command: "sleep 60", timeoutMs: SHORT_GATE_TIMEOUT_MS }],
    process.cwd(),
    () => undefined,
  )
  expect(gateBlocker(results)).toContain("configure a longer timeout_ms")
  expect(results[0]?.timedOut).toBe(true)
  expect(gateBlocker([{ passed: true, output: "ok" }])).toBeUndefined()
})

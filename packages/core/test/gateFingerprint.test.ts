import { afterEach, expect, test } from "bun:test"
import { writeFile } from "node:fs/promises"
import { join } from "node:path"
import { failureFingerprint } from "../src/gateFingerprint.ts"
import { gateBlocker } from "../src/gateResult.ts"
import { runGates } from "../src/gates.ts"
import { noop } from "../src/noop.ts"
import type { Gate } from "../src/types.ts"
import { removeFixtures } from "./execution.ts"
import { checkout, gatesDirectories, RED, RESET } from "./gatesFixtures.ts"

afterEach(() => removeFixtures(gatesDirectories.splice(0)))

test("failures differing only in printed timing repeat their fingerprint", async () => {
  const root = await checkout()
  const gate: Gate = { name: "suite", command: "cat report; exit 1" }
  const runWith = async (report: string) => {
    await writeFile(join(root, "report"), report)
    return runGates([gate], root, () => undefined)
  }
  const first = await runWith(
    [
      `${RED}(fail) adds [12.34ms]${RESET}`,
      "expected 3, received 4",
      "Ran 120 tests across 1 file. [1.23s]",
      "at 2026-10-20T12:34:56.789Z 12:34:56 (450 ms)",
      "",
    ].join("\n"),
  )
  const retimed = await runWith(
    [
      "(fail) adds [98.7ms]",
      "expected 3, received 4",
      "Ran 120 tests across 1 file. [4.5s]",
      "at 2026-10-21T01:02:03.004Z 01:02:03 (7 ms)",
      "",
    ].join("\n"),
  )
  expect(retimed[0]?.output).toContain("[98.7ms]")
  expect(gateBlocker(retimed, first[0]?.fingerprint)).toContain("Repeated identical gate failure")
  const different = await runWith(
    "(fail) adds [12.34ms]\nexpected 3, received 5\nRan 120 tests across 1 file. [1.23s]\n",
  )
  expect(gateBlocker(different, first[0]?.fingerprint)).toBeUndefined()
})

test("failure fingerprints keep counts and file locations distinct", () => {
  expect(failureFingerprint("a.ts:12:34 failed")).not.toBe(failureFingerprint("a.ts:12:35 failed"))
  expect(failureFingerprint("3 pass\n1 fail")).not.toBe(failureFingerprint("4 pass\n1 fail"))
  expect(failureFingerprint("took 5ms")).toBe(failureFingerprint("took 17 ms"))
})

test.each([
  ["Expected 30s, received 2s", "Expected 30s, received 25s"],
  ["Expected: [2s]", "Expected: [25s]"],
  ["Expected: (450 ms)", "Expected: (7 ms)"],
  ["Received: 2026-10-20T12:34:56.789Z", "Received: 2026-10-21T01:02:03.004Z"],
  ["Received: 12:34:56", "Received: 01:02:03"],
  ["2026-10-20T12:34:56.789Z should equal epoch", "2026-10-21T01:02:03.004Z should equal epoch"],
  ["12:34:56 should equal noon", "01:02:03 should equal noon"],
  ["(fail) waits 2s [3ms]", "(fail) waits 25s [4ms]"],
  ["gate 'check' (timeout 2s test) -> exit 1", "gate 'check' (timeout 25s test) -> exit 1"],
])("failure fingerprints preserve changing values: %s", (first, second) => {
  expect(failureFingerprint(first)).not.toBe(failureFingerprint(second))
})

test.each([
  [
    "test result: FAILED. 1 failed; finished in 0.04s",
    "test result: FAILED. 1 failed; finished in 0.5s",
  ],
  ["[2026-10-20T12:34:56.789Z] run failed", "[2026-10-21T01:02:03.004Z] run failed"],
  ["[12:34:56] run failed", "[01:02:03] run failed"],
])("recognizable timing diagnostics repeat their fingerprint: %s", (first, second) => {
  expect(failureFingerprint(first)).toBe(failureFingerprint(second))
})

test("a corrected duration assertion gets another gate correction", async () => {
  const root = await checkout()
  const gate: Gate = { name: "suite", command: "cat report; exit 1" }
  await writeFile(join(root, "report"), "Expected 30s, received 2s\n")
  const first = await runGates([gate], root, noop)
  await writeFile(join(root, "report"), "Expected 30s, received 25s\n")
  const second = await runGates([gate], root, noop)
  expect(second[0]?.passed).toBe(false)
  expect(gateBlocker(second, first[0]?.fingerprint)).toBeUndefined()
})

test("a gate's actual scratch path changes evidence but not its failure identity", async () => {
  const root = await checkout()
  const gate: Gate = {
    name: "suite",
    command: 'printf "missing: %s/%s\\n" "$TMPDIR" "$(cat input)"; exit 1',
  }
  const first = await runGates([gate], root, noop)
  const repeated = await runGates([gate], root, noop)
  expect(first[0]?.output).not.toBe(repeated[0]?.output)
  expect(gateBlocker(repeated, first[0]?.fingerprint)).toContain("Repeated identical gate failure")
  await writeFile(join(root, "input"), "different\n")
  const different = await runGates([gate], root, noop)
  expect(gateBlocker(different, first[0]?.fingerprint)).toBeUndefined()
})

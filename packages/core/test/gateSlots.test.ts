import { afterEach, expect, test } from "bun:test"
import { mkdtemp, readFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { parseFactoryConfig } from "../src/config.ts"
import { runGate } from "../src/gateRun.ts"
import { applyGateSlotLimit, DEFAULT_GATE_SLOTS } from "../src/gateSlots.ts"
import type { Gate } from "../src/types.ts"

/** The bound that lets one gate run at a time. */
const ONE_SLOT = 1
/** The bound that lets two gates run at a time. */
const TWO_SLOTS = 2
/** How long a gate runs, so two gates would overlap if they could. */
const GATE_SLEEP = "0.2"

/** A gate that records when it starts and when it ends. */
function recordingGate(name: string, file: string): Gate {
  return {
    name,
    command: `echo start >> ${file} && sleep ${GATE_SLEEP} && echo end >> ${file}`,
  }
}

function scratch(): Promise<string> {
  return mkdtemp(join(tmpdir(), "makina-gate-slots-"))
}

// The bound is process-wide, so a bound a test set would otherwise hold for every later test file of the process.
afterEach(() => {
  applyGateSlotLimit(DEFAULT_GATE_SLOTS)
})

test("gates beyond the bound wait for a free slot instead of running at once", async () => {
  applyGateSlotLimit(ONE_SLOT)
  const directory = await scratch()
  const file = join(directory, "log")
  await Promise.all([
    runGate(recordingGate("first", file), directory, () => undefined),
    runGate(recordingGate("second", file), directory, () => undefined),
  ])
  const lines = (await readFile(file, "utf8")).trim().split("\n")
  expect(lines).toEqual(["start", "end", "start", "end"])
})

test("the bound lets exactly as many gates run at once as it allows", async () => {
  applyGateSlotLimit(TWO_SLOTS)
  const directory = await scratch()
  const file = join(directory, "log")
  await Promise.all([
    runGate(recordingGate("first", file), directory, () => undefined),
    runGate(recordingGate("second", file), directory, () => undefined),
  ])
  const lines = (await readFile(file, "utf8")).trim().split("\n")
  expect(lines).toEqual(["start", "start", "end", "end"])
})

test("the settings set the process-wide bound on gate executions", async () => {
  parseFactoryConfig("gate_slots = 1\n")
  const directory = await scratch()
  const file = join(directory, "log")
  await Promise.all([
    runGate(recordingGate("first", file), directory, () => undefined),
    runGate(recordingGate("second", file), directory, () => undefined),
  ])
  const lines = (await readFile(file, "utf8")).trim().split("\n")
  expect(lines).toEqual(["start", "end", "start", "end"])
})

test("a bound that is not a positive integer is refused", () => {
  expect(() => parseFactoryConfig("gate_slots = 0\n")).toThrow(
    "factory.toml: gate_slots must be an integer >= 1",
  )
})

test("a gate that waits for a slot gives it up when the run is stopped", async () => {
  applyGateSlotLimit(ONE_SLOT)
  const directory = await scratch()
  const file = join(directory, "log")
  const controller = new AbortController()
  const reason = new Error("user stop")
  const first = runGate(recordingGate("first", file), directory, () => undefined)
  const second = runGate(recordingGate("second", file), directory, () => undefined, {
    signal: controller.signal,
  })
  controller.abort(reason)
  await expect(second).rejects.toThrow("user stop")
  await first
})

import { afterEach, expect, test } from "bun:test"
import { readFile } from "node:fs/promises"
import { join } from "node:path"
import { applyFactoryConfig, parseFactoryConfig } from "../src/config.ts"
import { runGate } from "../src/gateRun.ts"
import { applyGateSlotLimit, DEFAULT_GATE_SLOTS } from "../src/gateSlots.ts"
import type { Gate } from "../src/types.ts"
import { scratchDirectories } from "./execution.ts"

/** The bound that lets one gate run at a time. */
const ONE_SLOT = 1
/** The bound that lets two gates run at a time. */
const TWO_SLOTS = 2
/** How many 50 ms looks a gate under a one-gate bound takes for the other gate's start, which never comes. */
const SERIAL_LOOKS = 4
/** How many 50 ms looks a gate under a two-gate bound takes for the other gate's start, however slowly it spawns. */
const OVERLAP_LOOKS = 200

/**
 * A gate that records its start, then looks `looks` times for the other gate's start before it records its end,
 * so two gates that may run at once overlap whenever the second one starts.
 */
function recordingGate(name: string, file: string, looks = SERIAL_LOOKS): Gate {
  return {
    name,
    command: `echo start >> ${file}; i=0; until [ "$(grep -c start ${file})" -ge 2 ] || [ $i -ge ${looks} ]; do sleep 0.05; i=$((i+1)); done; echo end >> ${file}`,
  }
}

const scratch = scratchDirectories("makina-gate-slots-")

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
    runGate(recordingGate("first", file, OVERLAP_LOOKS), directory, () => undefined),
    runGate(recordingGate("second", file, OVERLAP_LOOKS), directory, () => undefined),
  ])
  const lines = (await readFile(file, "utf8")).trim().split("\n")
  expect(lines).toEqual(["start", "start", "end", "end"])
})

test("the settings set the process-wide bound on gate executions", async () => {
  applyFactoryConfig(parseFactoryConfig("gate_slots = 1\n"))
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

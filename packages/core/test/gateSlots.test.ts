import { expect, test } from "bun:test"
import { readFile } from "node:fs/promises"
import { join } from "node:path"
import {
  applyFactoryConfig,
  loadFactoryConfig,
  parseFactoryConfig,
  writeFactoryConfigText,
} from "../src/config.ts"
import { runGate } from "../src/gateRun.ts"
import { DEFAULT_GATE_SLOTS, gateSlot, gateSlots, holdGateSlotLimit } from "../src/gateSlots.ts"
import { withoutServiceSecrets } from "../src/serviceSecrets.ts"
import type { Gate } from "../src/types.ts"
import { scratchDirectories } from "./execution.ts"
import { within } from "./timing.ts"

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

test("a slow queue notice cannot delay a free slot or let another gate overtake", async () => {
  using _limit = holdGateSlotLimit(ONE_SLOT)
  const release = await gateSlot()
  const notice = Promise.withResolvers<void>()
  const order: string[] = []
  const take = async (name: string, report?: () => Promise<void>) => {
    const free = await gateSlot(undefined, report)
    order.push(name)
    free()
  }
  const first = take("first", () => notice.promise)
  const second = take("second")
  release()
  try {
    await within(second, "both queued gates to run before the notice settles")
    expect(order).toEqual(["first", "second"])
  } finally {
    notice.resolve()
    await within(Promise.all([first, second]), "queued gates to drain")
  }
})

test("a failed queue notice cannot leak a slot or prevent cancellation", async () => {
  using _limit = holdGateSlotLimit(ONE_SLOT)
  const release = await gateSlot()
  const controller = new AbortController()
  const queued = gateSlot(controller.signal, () => {
    throw new Error("notice unavailable")
  })
  controller.abort(new Error("gate cancelled"))
  release()
  await expect(queued).rejects.toThrow("gate cancelled")
  expect(gateSlots().saturated()).toBe(false)
})

test("gates beyond the bound wait for a free slot instead of running at once", async () => {
  using _limit = holdGateSlotLimit(ONE_SLOT)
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
  using _limit = holdGateSlotLimit(TWO_SLOTS)
  const directory = await scratch()
  const file = join(directory, "log")
  await Promise.all([
    runGate(recordingGate("first", file, OVERLAP_LOOKS), directory, () => undefined),
    runGate(recordingGate("second", file, OVERLAP_LOOKS), directory, () => undefined),
  ])
  const lines = (await readFile(file, "utf8")).trim().split("\n")
  expect(lines).toEqual(["start", "start", "end", "end"])
})

test("reading another repository's settings registers its secrets without raising the active gate limit", async () => {
  using _limit = holdGateSlotLimit(ONE_SLOT)
  const directory = await scratch()
  const secret = "MAKINA_GATE_LIMIT_TEST_TOKEN"
  await writeFactoryConfigText(
    directory,
    `gate_slots = ${TWO_SLOTS}\n[github]\ntoken_env = "${secret}"`,
  )
  const release = await gateSlot()
  try {
    expect((await loadFactoryConfig(directory)).gateSlots).toBe(TWO_SLOTS)
    expect(withoutServiceSecrets({ [secret]: "hidden" })).toEqual({})
    expect(gateSlots().saturated()).toBe(true)
  } finally {
    release()
  }
})

test("applying settings alone cannot throttle another repository's work", async () => {
  using _limit = holdGateSlotLimit(TWO_SLOTS)
  applyFactoryConfig(parseFactoryConfig("gate_slots = 1\n"))
  const release = await gateSlot()
  try {
    expect(gateSlots().saturated()).toBe(false)
  } finally {
    release()
  }
})

test("overlapping limits survive reload and a queued gate starts when the last stricter owner exits", async () => {
  const reloaded = (await import(
    `../src/gateSlots.ts?reload=${Date.now()}`
  )) as typeof import("../src/gateSlots.ts")
  const first = await gateSlot()
  try {
    using earlier = holdGateSlotLimit(ONE_SLOT)
    using _later = reloaded.holdGateSlotLimit(DEFAULT_GATE_SLOTS + 1)
    expect(reloaded.gateSlots().saturated()).toBe(true)
    using strict = reloaded.holdGateSlotLimit(ONE_SLOT)
    earlier[Symbol.dispose]()
    expect(gateSlots().saturated()).toBe(true)
    const queued = gateSlot()
    strict[Symbol.dispose]()
    const second = await within(queued, "the stricter limits to lift")
    try {
      expect(gateSlots().saturated()).toBe(false)
    } finally {
      second()
    }
  } finally {
    first()
  }
})

test("a bound that is not a positive integer is refused", () => {
  expect(() => parseFactoryConfig("gate_slots = 0\n")).toThrow(
    "factory.toml: gate_slots must be an integer >= 1",
  )
})

test("a gate that waits for a slot gives it up when the run is stopped", async () => {
  using _limit = holdGateSlotLimit(ONE_SLOT)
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

import { expect, setSystemTime, test } from "bun:test"
import process from "node:process"
import { END_CUT_MARK } from "../src/excerpt.ts"
import { runGatesApplyingFixes } from "../src/gateFix.ts"
import type { GateProgress } from "../src/gateResult.ts"
import { applyGateSlotLimit, gateSlot } from "../src/gateSlots.ts"
import {
  LIVE_OUTPUT_INTERVAL_MS,
  LIVE_OUTPUT_LINE_CHARACTERS,
  liveOutputObserver,
  runGates,
} from "../src/gates.ts"
import { runShellWith } from "../src/runShell.ts"

/** The bound the queueing test fills before a third command asks for a slot. */
const TWO_SLOTS = 2

test("the live observer shows the latest line, including the one still being printed, once per interval", () => {
  const emitted: string[] = []
  const observe = liveOutputObserver((line) => emitted.push(line))
  observe("first line\nsecond")
  observe(" line\r\n\n")
  observe("third")
  // The first chunk emits its latest line; the rest fall inside the interval and are not shown.
  expect(emitted).toEqual(["second"])
})

test("live output keeps a bounded Unicode tail across chunks and replaces it on carriage return", () => {
  const emitted: string[] = []
  const observe = liveOutputObserver((line) => emitted.push(line))
  const start = Date.now()
  const ending = "x".repeat(LIVE_OUTPUT_LINE_CHARACTERS - END_CUT_MARK.length - 1)
  try {
    setSystemTime(new Date(start))
    observe("starting")
    observe("x".repeat(LIVE_OUTPUT_LINE_CHARACTERS))
    observe("🟢")
    setSystemTime(new Date(start + LIVE_OUTPUT_INTERVAL_MS))
    observe(ending)
    setSystemTime(new Date(start + LIVE_OUTPUT_INTERVAL_MS + LIVE_OUTPUT_INTERVAL_MS))
    observe("\rfinished\r\n")
    expect(emitted).toEqual(["starting", END_CUT_MARK + ending, "finished"])
  } finally {
    setSystemTime()
  }
})

test("a running command's output reaches the observer as it is printed", async () => {
  const chunks: string[] = []
  const result = await runShellWith(process.cwd(), "printf 'hello\\n'", {
    onOutput: (text) => chunks.push(text),
  })
  expect(result.code).toBe(0)
  expect(chunks.join("")).toContain("hello")
})

test("a sweep reports each command as a start and its output as output events", async () => {
  const events: GateProgress[] = []
  const results = await runGates(
    [{ name: "say", command: "printf 'working\\n'" }],
    process.cwd(),
    () => undefined,
    {
      onProgress: (progress) => {
        events.push(progress)
      },
    },
  )
  expect(results.every((result) => result.passed)).toBe(true)
  const starts = events.filter((event) => event.kind === "start")
  expect(starts.map((event) => [event.phase, event.step, event.command])).toEqual([
    ["gate", "say", "printf 'working\\n'"],
  ])
  const outputs = events.filter((event) => event.kind === "output")
  expect(outputs.map((event) => event.output)).toContain("working")
  expect(outputs.every((event) => event.phase === "gate" && event.step === "say")).toBe(true)
})

test("a command queued behind every gate slot reports its wait before it waits", async () => {
  // The bound is process-wide and the settings read last set it, so the test states the bound it fills.
  applyGateSlotLimit(TWO_SLOTS)
  const first = await gateSlot()
  const second = await gateSlot()
  let waited: string | undefined
  const queued = gateSlot(undefined, () => {
    waited = "queued"
  })
  // Released whatever the assertion finds, so a failure here never leaves later gates waiting for a slot.
  first()
  const release = await queued
  release()
  second()
  expect(waited).toBe("queued")
})

test("an approved fix reports its start and its output as a fix step in the sweep", async () => {
  const events: GateProgress[] = []
  await runGatesApplyingFixes(
    [{ name: "flaky", command: "false", fix: "printf 'fixing\\n'" }],
    process.cwd(),
    () => undefined,
    {
      onProgress: (progress) => {
        events.push(progress)
      },
    },
  )
  const fixStarts = events.filter((event) => event.phase === "fix" && event.kind === "start")
  expect(fixStarts.map((event) => [event.step, event.command])).toEqual([
    ["flaky (fix)", "printf 'fixing\\n'"],
  ])
  expect(events.some((event) => event.phase === "fix" && event.output === "fixing")).toBe(true)
})

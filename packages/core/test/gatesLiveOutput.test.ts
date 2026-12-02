import { expect, test } from "bun:test"
import process from "node:process"
import { runGatesApplyingFixes } from "../src/gateFix.ts"
import type { GateProgress } from "../src/gateResult.ts"
import { gateSlot } from "../src/gateSlots.ts"
import { liveOutputObserver, runGates } from "../src/gates.ts"
import { runShellWith } from "../src/runShell.ts"

test("the live observer shows the latest line, including the one still being printed, once per interval", () => {
  const emitted: string[] = []
  const observe = liveOutputObserver((line) => emitted.push(line))
  observe("first line\nsecond")
  observe(" line\r\n\n")
  observe("third")
  // The first chunk emits its latest line; the rest fall inside the interval and are not shown.
  expect(emitted).toEqual(["second"])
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
  const first = await gateSlot()
  const second = await gateSlot()
  let waited: string | undefined
  const queued = gateSlot(undefined, () => {
    waited = "queued"
  })
  expect(waited).toBe("queued")
  first()
  const release = await queued
  release()
  second()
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

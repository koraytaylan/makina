import { expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import process from "node:process"
import { runShell } from "../src/runShell.ts"

const TIMEOUT_MS = 100
const OUTPUT_LIMIT_EXIT_CODE = 124
const OUTPUT_LIMIT_BYTES = 67_108_864
const EXPECTED_FAILURE_CODE = 7
const INTERRUPTED_EXIT_CODE = 130

test("gate output and failing exit codes are preserved", async () => {
  const result = await runShell(process.cwd(), "echo stdout; echo stderr >&2; exit 7")
  expect(result.code).toBe(EXPECTED_FAILURE_CODE)
  expect(result.output).toContain("stdout")
  expect(result.output).toContain("stderr")
})

test("gate output overflow stays bounded without an execution deadline", async () => {
  const result = await runShell(process.cwd(), `head -c ${OUTPUT_LIMIT_BYTES + 1} /dev/zero`)
  expect(result.code).toBe(OUTPUT_LIMIT_EXIT_CODE)
  expect(result.output.length).toBe(OUTPUT_LIMIT_BYTES)
})

test("explicit task-tool cancellation kills the gate process group", async () => {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS)
  const result = await runShell(process.cwd(), "sleep 60 & echo $!; wait", controller.signal)
  clearTimeout(timer)
  expect(result.code).toBe(INTERRUPTED_EXIT_CODE)
  const pid = Number(result.output.trim())
  const status = spawnSync("ps", ["-o", "stat=", "-p", String(pid)], {
    encoding: "utf8",
  }).stdout.trim()
  expect(status === "" || status.startsWith("Z")).toBe(true)
})

test("an already interrupted gate never starts", async () => {
  const controller = new AbortController()
  controller.abort()
  expect(await runShell(process.cwd(), "exit 0", controller.signal)).toEqual({
    code: INTERRUPTED_EXIT_CODE,
    output: "gate interrupted",
  })
})

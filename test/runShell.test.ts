import { expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { access } from "node:fs/promises"
import process from "node:process"
import { buildDirectory } from "../src/execution.ts"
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

test("gate output overflow stays bounded", async () => {
  const result = await runShell(process.cwd(), `head -c ${OUTPUT_LIMIT_BYTES + 1} /dev/zero`)
  expect(result.code).toBe(OUTPUT_LIMIT_EXIT_CODE)
  expect(result.output.length).toBe(OUTPUT_LIMIT_BYTES)
})

test("a gate deadline kills descendants and reports its millisecond bound", async () => {
  const result = await runShell(process.cwd(), "sleep 60 & echo $!; wait", undefined, TIMEOUT_MS)
  expect(result.code).toBe(OUTPUT_LIMIT_EXIT_CODE)
  expect(result.timedOut).toBe(true)
  expect(result.output).toContain(`timed out after ${TIMEOUT_MS} ms`)
  const pid = Number(result.output.split("\n")[0])
  const status = spawnSync("ps", ["-o", "stat=", "-p", String(pid)], {
    encoding: "utf8",
  }).stdout.trim()
  expect(status === "" || status.startsWith("Z")).toBe(true)
})

test("gate environments override shared Cargo targets and clean private scratch", async () => {
  const original = process.env.CARGO_TARGET_DIR
  process.env.CARGO_TARGET_DIR = "/shared-target"
  try {
    const first = await runShell(process.cwd(), 'printf "%s\\n%s" "$CARGO_TARGET_DIR" "$TMPDIR"')
    const second = await runShell(process.cwd(), 'printf "%s\\n%s" "$CARGO_TARGET_DIR" "$TMPDIR"')
    const [target, scratch] = first.output.split("\n")
    expect(target).toBe(`${buildDirectory(process.cwd())}/target`)
    expect(second.output.split("\n")[0]).toBe(target)
    expect(second.output.split("\n")[1]).not.toBe(scratch)
    await expect(access(scratch ?? "")).rejects.toThrow()
    expect(buildDirectory(`${process.cwd()}/sibling`)).not.toBe(buildDirectory(process.cwd()))
  } finally {
    if (original === undefined) delete process.env.CARGO_TARGET_DIR
    else process.env.CARGO_TARGET_DIR = original
  }
})

test("invalid deadline values refuse execution", async () => {
  await expect(runShell(process.cwd(), "exit 0", undefined, 0)).rejects.toThrow("positive integer")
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

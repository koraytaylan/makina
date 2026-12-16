import { afterEach, expect, test } from "bun:test"
import { join } from "node:path"
import { SESSION_ID_FIELD } from "../src/externalKeys.ts"
import type { GateResult } from "../src/gateResult.ts"
import { gitOk } from "../src/git.ts"
import type { ToolExecution } from "../src/pluginContract.ts"
import type { Gate } from "../src/types.ts"
import { bindVerification, clearVerification } from "../src/verification.ts"
import { MAX_SWEEP_FAILURE_CHARACTERS, verifyToolDefinition } from "../src/verifyTool.ts"
import { initTestRepository, scratchDirectories } from "./execution.ts"

import { SHORT_GATE_TIMEOUT_MS } from "./gatesFixtures.ts"

const scratch = scratchDirectories("verify-tool-")
const SESSION = "verify-tool-session"

afterEach(() => clearVerification(SESSION))

/** Run the tool as a bound session and parse its reply. */
async function verify(input: unknown): Promise<unknown> {
  const execution = { [SESSION_ID_FIELD]: SESSION, signal: new AbortController().signal }
  const reply = await verifyToolDefinition().execute(input, execution as ToolExecution)
  return JSON.parse((reply as { content: string }).content)
}

/** A repository whose checkout gates can prove. */
async function committedRepository(): Promise<string> {
  const root = await scratch()
  await initTestRepository(root)
  await gitOk(root, ["commit", "-q", "--allow-empty", "-m", "base"])
  return root
}

/** A session bound to a passing gate, a failing gate and a request-only gate that leaves a mark. */
async function boundSession(): Promise<void> {
  bindVerification(SESSION, await committedRepository(), [
    { name: "loud", command: "seq 1 5000; true", scope: "task" },
    { name: "broken", command: "echo the reason; exit 3", scope: "task" },
    { name: "plan-wide", command: "echo reached; exit 9", scope: "task", requestOnly: true },
  ])
}

test("all runs only what judges the role's work, one row each, with only a failure's output", async () => {
  await boundSession()
  expect(await verify({ all: true })).toEqual([
    { name: "loud", passed: true },
    { name: "broken", passed: false, output: expect.stringContaining("the reason") },
  ])
})

test("all collects independent failures and subsequent passes within one output budget", async () => {
  const flood = "seq 1 40000 | tr '\\n' ' '; exit 1"
  bindVerification(SESSION, await committedRepository(), [
    { name: "lint", command: flood },
    { name: "tests", command: flood },
    { name: "types", command: "true" },
  ])
  const rows = (await verify({ all: true })) as { name: string; passed: boolean; output?: string }[]
  expect(rows).toEqual([
    { name: "lint", passed: false, output: expect.stringContaining("characters omitted") },
    { name: "tests", passed: false, output: expect.stringContaining("characters omitted") },
    { name: "types", passed: true },
  ])
  expect(rows.map((row) => row.output).join("").length).toBeLessThanOrEqual(
    MAX_SWEEP_FAILURE_CHARACTERS,
  )
})

test("all names unrun checks after a setup failure, timeout or checkout violation", async () => {
  const stopped = async (gate: Gate) => {
    const root = await committedRepository()
    bindVerification(SESSION, root, [gate, { name: "later", command: "touch unexpected" }])
    expect(await verify({ all: true })).toEqual([
      { name: gate.name, passed: false, output: expect.any(String) },
      { name: "later", skipped: expect.stringContaining(gate.name) },
    ])
    expect(await Bun.file(join(root, "unexpected")).exists()).toBe(false)
  }
  await stopped({
    name: "install",
    command: "true",
    setup: [{ name: "prepare", command: "exit 1" }],
  })
  await stopped({ name: "timeout", command: "sleep 30", timeoutMs: SHORT_GATE_TIMEOUT_MS })
  await stopped({ name: "mutation", command: "touch stray" })
})

test("a request-only gate still runs by name and is listed", async () => {
  await boundSession()
  expect(await verify({ name: "plan-wide" })).toEqual([
    expect.objectContaining({ passed: false, output: expect.stringContaining("reached") }),
  ])
  expect(await verify({})).toContainEqual(expect.objectContaining({ requestOnly: true }))
})

test("a failure's output in an all sweep stays within its bound", async () => {
  bindVerification(SESSION, await committedRepository(), [
    { name: "flood", command: "seq 1 40000 | tr '\\n' ' '; exit 1", scope: "task" },
  ])
  const [row] = (await verify({ all: true })) as { output: string }[]
  expect(row?.output).toContain("characters omitted")
  expect(row?.output.length).toBeLessThanOrEqual(MAX_SWEEP_FAILURE_CHARACTERS)
})

test("an eligible command failure tells the role to leave the fix to the host, by name and in an all sweep", async () => {
  bindVerification(SESSION, await committedRepository(), [
    { name: "style", command: "echo unformatted; exit 1", scope: "task", fix: "fmt --write" },
    { name: "broken", command: "exit 3", scope: "task" },
  ])
  const notice =
    "If this command fails during acceptance, the host can run its approved fix (fmt --write)"
  const [named] = (await verify({ name: "style" })) as { passed: boolean; output: string }[]
  expect(named?.passed).toBe(false)
  expect(named?.output).toContain("unformatted")
  expect(named?.output).toContain(notice)
  const [swept] = (await verify({ all: true })) as { output: string }[]
  expect(swept?.output).toContain(notice)
  // The role never runs the fix: the check still fails in its checkout.
  const [again] = (await verify({ name: "style" })) as { passed: boolean }[]
  expect(again?.passed).toBe(false)
})

test("a failed setup, a timeout and a checkout violation never promise an automatic fix", async () => {
  const check = { command: "true", fix: "touch should-not-run" }
  bindVerification(SESSION, await committedRepository(), [
    { ...check, name: "setup", setup: [{ name: "prepare", command: "exit 1" }] },
    { ...check, name: "slow", command: "sleep 30", timeoutMs: SHORT_GATE_TIMEOUT_MS },
    { ...check, name: "mutation", command: "touch stray" },
  ])
  const failure = async (name: string) => {
    const [row] = (await verify({ name })) as GateResult[]
    expect(row?.passed).toBe(false)
    expect(row?.output).not.toContain("approved fix")
    return row
  }
  expect((await failure("setup"))?.preparation).toBe(true)
  expect((await failure("slow"))?.timedOut).toBe(true)
  expect((await failure("mutation"))?.violation).toBe(true)
})

test("a failed check without a fix, and a passing check with one, carry no fix notice", async () => {
  bindVerification(SESSION, await committedRepository(), [
    { name: "style", command: "true", scope: "task", fix: "fmt --write" },
    { name: "broken", command: "exit 3", scope: "task" },
  ])
  const rows = (await verify({ name: "broken" })) as { output: string }[]
  expect(rows[0]?.output).not.toContain("approved fix")
  const [passing] = (await verify({ name: "style" })) as { passed: boolean; output: string }[]
  expect(passing?.passed).toBe(true)
  expect(passing?.output).not.toContain("approved fix")
})

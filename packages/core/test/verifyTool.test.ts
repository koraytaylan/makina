import { afterEach, expect, test } from "bun:test"
import { SESSION_ID_FIELD } from "../src/externalKeys.ts"
import { gitOk } from "../src/git.ts"
import type { ToolExecution } from "../src/pluginContract.ts"
import { bindVerification, clearVerification } from "../src/verification.ts"
import { MAX_SWEEP_FAILURE_CHARACTERS, verifyToolDefinition } from "../src/verifyTool.ts"
import { initTestRepository, scratchDirectories } from "./execution.ts"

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

test("a failed check with a fix tells the role the host corrects it, by name and in an all sweep", async () => {
  bindVerification(SESSION, await committedRepository(), [
    { name: "style", command: "echo unformatted; exit 1", scope: "task", fix: "fmt --write" },
    { name: "broken", command: "exit 3", scope: "task" },
  ])
  const notice =
    "The host corrects this failure itself: it runs this check's approved fix (fmt --write)"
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

import { afterEach, expect, test } from "bun:test"
import { MESSAGE_ID_KEY, SESSION_ID_FIELD } from "@makina/core/externalKeys.ts"
import { forEachSequentially } from "@makina/core/sequential.ts"
import type { Result } from "@opencode/plugin/promise/tool"
import { checkedExecuteResult, UNCALLED_TOOL_NOTE } from "../src/executeCheck.ts"
import { pluginSessionsFixture } from "./pluginSessionsFixture.ts"

const cleanups: Array<() => Promise<void>> = []
afterEach(() => forEachSequentially(cleanups.splice(0).reverse(), (cleanup) => cleanup()))

/** The code a repair architect sent: a tool call inside an async main() that nothing calls. */
const UNCALLED_MAIN =
  'async function main() {\n  const r = await tools.makina.repair({ plan: "0009" });\n  return r;\n}'

/** An `execute` result as the host records it: its text parts and the tool calls the code made. */
function executeResult(text: string, toolCalls: unknown[]): Result {
  return { content: [{ type: "text", text }], metadata: { toolCalls, truncated: false } }
}

/** The `execute.after` event the host fires for one completed call of a session. */
function completedExecute(sessionId: string, code: string, result: Result) {
  const ids = Object.fromEntries([
    [SESSION_ID_FIELD, sessionId],
    [MESSAGE_ID_KEY, "message"],
  ])
  return {
    ...ids,
    tool: "execute",
    agent: "build",
    id: "call",
    input: { code },
    status: "completed" as const,
    result,
  }
}

test("code that names a tool but ran none gets the note, so its null is never read as a tool's answer", () => {
  const checked = checkedExecuteResult({ code: UNCALLED_MAIN }, executeResult("null", []))
  expect(checked.content).toEqual([
    { type: "text", text: "null" },
    { type: "text", text: UNCALLED_TOOL_NOTE },
  ])
  expect(checked.metadata).toEqual({ toolCalls: [], truncated: false })
  expect(UNCALLED_TOOL_NOTE).toContain("async function main() never invoked")
})

test("a result is left alone when a tool ran, a value came back, or the code named no tool", () => {
  const ran = executeResult("null", [{ tool: "makina.repair" }])
  expect(checkedExecuteResult({ code: UNCALLED_MAIN }, ran)).toBe(ran)
  const valued = executeResult('{"ok":true}', [])
  expect(checkedExecuteResult({ code: UNCALLED_MAIN }, valued)).toBe(valued)
  const pure = executeResult("null", [])
  expect(checkedExecuteResult({ code: "const x = 1" }, pure)).toBe(pure)
  const unrecorded: Result = { content: [{ type: "text", text: "null" }] }
  expect(checkedExecuteResult({ code: UNCALLED_MAIN }, unrecorded)).toBe(unrecorded)
})

test("a plain-text or empty null result is checked like a listed one", () => {
  const plain: Result = { content: "null", metadata: { toolCalls: [] } }
  expect(checkedExecuteResult({ code: UNCALLED_MAIN }, plain).content).toEqual([
    { type: "text", text: "null" },
    { type: "text", text: UNCALLED_TOOL_NOTE },
  ])
  const empty: Result = { metadata: { toolCalls: [] } }
  expect(checkedExecuteResult({ code: UNCALLED_MAIN }, empty).content).toEqual([
    { type: "text", text: UNCALLED_TOOL_NOTE },
  ])
})

test("the host check rewrites a role session's execute result and no other session's or tool's", async () => {
  const f = await pluginSessionsFixture(cleanups)
  const role = await f.spawn()
  const event = completedExecute(role, UNCALLED_MAIN, executeResult("null", []))
  await f.fireToolHook("execute.after", event)
  expect(event.result.content?.at(-1)).toEqual({ type: "text", text: UNCALLED_TOOL_NOTE })

  const chat = completedExecute("main-chat", UNCALLED_MAIN, executeResult("null", []))
  await f.fireToolHook("execute.after", chat)
  expect(chat.result.content).toEqual([{ type: "text", text: "null" }])
  const shell = {
    ...completedExecute(role, UNCALLED_MAIN, executeResult("null", [])),
    tool: "shell",
  }
  await f.fireToolHook("execute.after", shell)
  expect(shell.result.content).toEqual([{ type: "text", text: "null" }])
})

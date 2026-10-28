import { expect, test } from "bun:test"
import { createBridgeQueue } from "../src/claude/bridgeQueue.ts"
import { createClaudeHost } from "../src/claude/host.ts"
import { startClaudeServer } from "../src/claude/lifecycle.ts"
import type { FramedLine } from "../src/claude/mcpMessages.ts"
import { MCP_PROTOCOL_VERSIONS } from "../src/claude/mcpProtocol.ts"
import { serveMcp } from "../src/claude/mcpServe.ts"
import { withStateHome } from "./env.ts"
import { scratchDirectories } from "./execution.ts"

const scratch = scratchDirectories("claude-serve-")

/** Session the served engine is launched for. */
const SESSION_ID = "session-1"
/** Request ids of the tools/list and tools/call the served session makes. */
const LIST_ID = 2
const CALL_ID = 3

/** The initialize request a served session opens with. */
const INITIALIZE_REQUEST = JSON.stringify({
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: {
    protocolVersion: MCP_PROTOCOL_VERSIONS[0],
    capabilities: {},
    clientInfo: { name: "t", version: "0" },
  },
})

test("a served MCP session lists makina_verify and answers its call through the production engine path", async () => {
  const root = await scratch()
  const queue = createBridgeQueue(() => "servedverifynonce")
  const replies: string[] = []
  const input: FramedLine[] = [
    { kind: "line", text: INITIALIZE_REQUEST },
    { kind: "line", text: JSON.stringify({ jsonrpc: "2.0", id: LIST_ID, method: "tools/list" }) },
    {
      kind: "line",
      text: JSON.stringify({
        jsonrpc: "2.0",
        id: CALL_ID,
        method: "tools/call",
        params: { name: "verify", arguments: {} },
      }),
    },
  ]
  await withStateHome("claude-serve-state-", async () => {
    const lifecycle = await startClaudeServer(
      { projectDir: root, sessionId: SESSION_ID, bridgeToken: "served-token" },
      queue,
      { createHost: createClaudeHost, serve: serveMcp },
    )
    await lifecycle.run(
      (async function* () {
        yield* input
      })(),
      (line) => replies.push(line),
      new AbortController().signal,
    )
  })
  const byId = new Map(replies.map((line) => [JSON.parse(line).id, JSON.parse(line)]))
  const listed = byId
    .get(LIST_ID)
    .result.tools.map((definition: { name: string }) => definition.name)
  expect(listed).toContain("verify")
  const call = byId.get(CALL_ID).result
  expect(call.isError).toBe(true)
  expect(JSON.parse(call.content[0].text)).toMatchObject({ ok: false })
})

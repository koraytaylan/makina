import { expect, test } from "bun:test"
import { createBridgeQueue } from "../src/claude/bridgeQueue.ts"
import { createClaudeHost } from "../src/claude/host.ts"
import { startClaudeServer } from "../src/claude/lifecycle.ts"
import type { FramedLine } from "../src/claude/mcpMessages.ts"
import { serveMcp } from "../src/claude/mcpServe.ts"
import { BRIDGE_TEST_TOKEN, initializeRequest, SESSION_ID } from "./claudeMcpHarness.ts"
import { withStateHome } from "./env.ts"
import { scratchDirectories } from "./execution.ts"
import { within } from "./timing.ts"

/** Bound on the whole serve run, so a hung server fails at a named limit instead of the runner timeout. */
const SERVE_RUN_TIMEOUT_MS = 10_000

const scratch = scratchDirectories("claude-serve-")

/** Request ids of the tools/list and tools/call the served session makes. */
const LIST_ID = 2
const CALL_ID = 3

/** The initialize request a served session opens with. */
const INITIALIZE_REQUEST = initializeRequest(1)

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
      { projectDir: root, sessionId: SESSION_ID, bridgeToken: BRIDGE_TEST_TOKEN },
      queue,
      { createHost: createClaudeHost, serve: serveMcp },
    )
    await within(
      lifecycle.run(
        (async function* () {
          yield* input
        })(),
        (line) => replies.push(line),
        new AbortController().signal,
      ),
      "claude server run",
      SERVE_RUN_TIMEOUT_MS,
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

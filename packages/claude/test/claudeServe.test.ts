import { expect, test } from "bun:test"
import { withStateHome } from "@makina/core/test/env.ts"
import { scratchDirectories } from "@makina/core/test/execution.ts"
import { within } from "@makina/core/test/timing.ts"
import { createBridgeQueue } from "../src/bridgeQueue.ts"
import { createClaudeHost } from "../src/host.ts"
import { startClaudeServer } from "../src/lifecycle.ts"
import { serveMcp } from "../src/mcpServe.ts"
import { engineConfig, serveToUnload } from "./claudeLifecycleFixtures.ts"
import { framedInput, initializeRequest, SESSION_ID } from "./claudeMcpHarness.ts"

/** Bound on the served connection and the unload after it, so a hung server fails at a named limit instead of the runner timeout. */
const SERVE_RUN_TIMEOUT_MS = 10_000

const scratch = scratchDirectories("claude-serve-")

/** Request ids of the tools/list and tools/call the served session makes. */
const LIST_ID = 2
const CALL_ID = 3

/** The initialize request a served session opens with. */
const INITIALIZE_REQUEST = initializeRequest(1)

test("a served MCP session lists makina_verify and answers its call through the production engine path", async () => {
  const root = await scratch()
  const queue = createBridgeQueue()
  const replies: string[] = []
  const input = [
    INITIALIZE_REQUEST,
    JSON.stringify({ jsonrpc: "2.0", id: LIST_ID, method: "tools/list" }),
    JSON.stringify({
      jsonrpc: "2.0",
      id: CALL_ID,
      method: "tools/call",
      params: { name: "verify", arguments: {} },
    }),
  ]
  await withStateHome("claude-serve-state-", async () => {
    const lifecycle = await startClaudeServer(engineConfig(root, SESSION_ID), queue, {
      createHost: createClaudeHost,
      serve: serveMcp,
    })
    await within(
      serveToUnload(lifecycle, framedInput(input), (line) => {
        replies.push(line)
      }),
      "claude server connection",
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

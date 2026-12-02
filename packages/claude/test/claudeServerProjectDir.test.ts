import { expect, test } from "bun:test"
import { existsSync } from "node:fs"
import { join } from "node:path"
import process from "node:process"
import { PRODUCT_NAME } from "@makina/core/commandText.ts"
import { scratchDirectories } from "@makina/core/test/execution.ts"
import { within } from "@makina/core/test/timing.ts"
import { BRIDGE_TOKEN_DIRECTORY } from "../src/bridgeProtocol.ts"
import {
  CREDENTIAL_ROOT_VARIABLE,
  MCP_HARNESS_ENTRY,
  PROJECT_DIR_VARIABLE,
} from "./claudeMcpHarness.ts"

const scratch = scratchDirectories("claude-project-dir-")
/** Bound on the server process exiting, so a hung entry fails at a named limit. */
const EXIT_BOUND_MS = 20_000

test("the server refuses to start without CLAUDE_PROJECT_DIR, before it writes any bridge credential", async () => {
  const credentialRoot = await scratch()
  const { stderr, code } = await runServerEntry({
    ...Object.fromEntries(
      Object.entries(Bun.env).filter(([name]) => name !== PROJECT_DIR_VARIABLE),
    ),
    [CREDENTIAL_ROOT_VARIABLE]: credentialRoot,
  })
  expect(code).toBe(1)
  expect(stderr).toContain(`${PRODUCT_NAME} claude server failed: CLAUDE_PROJECT_DIR is not set`)
  expect(existsSync(join(credentialRoot, BRIDGE_TOKEN_DIRECTORY))).toBe(false)
})

/** Runs the test server entry with exactly `env`, waiting at most EXIT_BOUND_MS. */
async function runServerEntry(
  env: Record<string, string>,
): Promise<{ stderr: string; code: number }> {
  const server = Bun.spawn([process.execPath, MCP_HARNESS_ENTRY], {
    env,
    stdin: "ignore",
    stdout: "ignore",
    stderr: "pipe",
  })
  try {
    return await within(
      Promise.all([new Response(server.stderr).text(), server.exited]).then(([stderr, code]) => ({
        stderr,
        code,
      })),
      "server startup refusal",
      EXIT_BOUND_MS,
    )
  } finally {
    // A hung entry must not outlive the test that timed out waiting for it.
    server.kill("SIGKILL")
    await server.exited
  }
}

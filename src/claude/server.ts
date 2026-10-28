#!/usr/bin/env bun
/**
 * Stdio entry of the Claude Code engine, the command `.mcp.json` runs for each
 * session. It issues this process's bridge token, then serves MCP over stdin and
 * stdout until stdin closes or SIGINT arrives; both end in the lifecycle's one unload.
 */

import { randomBytes } from "node:crypto"
import { mkdir } from "node:fs/promises"
import { dirname, join, resolve } from "node:path"
import process from "node:process"
import { createInterface } from "node:readline"
import { errorMessage } from "../errorMessage.ts"
import { PRIVATE_DIRECTORY_MODE, PRIVATE_FILE_MODE, writeFileAtomic } from "../fsPath.ts"
import { BRIDGE_BOOT_NONCE_BYTES, BRIDGE_TOKEN_RELATIVE_PATH } from "./bridgeProtocol.ts"
import { createBridgeQueue } from "./bridgeQueue.ts"
import type { ClaudeEngineConfig } from "./contract.ts"
import { createClaudeHost } from "./host.ts"
import { startClaudeServer } from "./lifecycle.ts"
import { serveMcp } from "./mcpProtocol.ts"

/** Length of the random bridge credential in bytes (256 bits as hex). */
const BRIDGE_TOKEN_BYTES = 32

/** Plugin root: this file lives at <root>/src/claude, and the mod reads the credential under the root. */
const PLUGIN_ROOT = resolve(import.meta.dir, "..", "..")

/** Generate and persist this process's bridge token under the plugin root, replacing any earlier one. */
async function issueBridgeToken(): Promise<string> {
  const token = randomBytes(BRIDGE_TOKEN_BYTES).toString("hex")
  const path = join(PLUGIN_ROOT, BRIDGE_TOKEN_RELATIVE_PATH)
  await mkdir(dirname(path), { recursive: true, mode: PRIVATE_DIRECTORY_MODE })
  await writeFileAtomic(path, token, { mode: PRIVATE_FILE_MODE })
  return token
}

/** Launch configuration Claude Code provides to an MCP server it starts. */
function engineConfig(projectDir: string, bridgeToken: string): ClaudeEngineConfig {
  return {
    projectDir,
    sessionId: Bun.env.CLAUDE_CODE_SESSION_ID || undefined,
    bridgeToken,
  }
}

async function main(): Promise<void> {
  const projectDir = Bun.env.CLAUDE_PROJECT_DIR
  if (!projectDir) {
    throw new Error("CLAUDE_PROJECT_DIR is not set")
  }
  const bridgeToken = await issueBridgeToken()
  const queue = createBridgeQueue(() => randomBytes(BRIDGE_BOOT_NONCE_BYTES).toString("hex"))
  const lifecycle = await startClaudeServer(engineConfig(projectDir, bridgeToken), queue, {
    createHost: createClaudeHost,
    serve: serveMcp,
  })
  const controller = new AbortController()
  const lines = createInterface({ input: process.stdin, crlfDelay: Number.POSITIVE_INFINITY })
  // SIGINT aborts the lifecycle and closes stdin, so the stdio loop ends even while it waits for a line.
  process.once("SIGINT", () => {
    controller.abort()
    lines.close()
  })
  await lifecycle.run(lines, (line) => process.stdout.write(`${line}\n`), controller.signal)
  lines.close()
}

if (import.meta.main) {
  main().catch((error: unknown) => {
    process.stderr.write(`makina claude server failed: ${errorMessage(error)}\n`)
    process.exitCode = 1
  })
}

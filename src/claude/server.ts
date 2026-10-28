#!/usr/bin/env bun
/**
 * Stdio entry of the Claude Code engine, the command `.mcp.json` runs for each
 * session. It issues this process's bridge token, then serves MCP over stdin and
 * stdout until stdin closes or SIGINT arrives; both end in the lifecycle's one unload.
 */

import { randomBytes } from "node:crypto"
import { mkdir } from "node:fs/promises"
import { dirname, join } from "node:path"
import process from "node:process"
import { createInterface } from "node:readline"
import { errorMessage } from "../errorMessage.ts"
import { PRIVATE_DIRECTORY_MODE, PRIVATE_FILE_MODE, writeFileAtomic } from "../fsPath.ts"
import { makinaStateHome, repoKey } from "../stateHome.ts"
import { BRIDGE_BOOT_NONCE_BYTES } from "./bridgeProtocol.ts"
import { createBridgeQueue } from "./bridgeQueue.ts"
import type { ClaudeEngineConfig } from "./contract.ts"
import { createClaudeHost } from "./host.ts"
import { startClaudeServer } from "./lifecycle.ts"
import { serveMcp } from "./mcpProtocol.ts"

/** Length of the random bridge credential in bytes (256 bits as hex). */
const BRIDGE_TOKEN_BYTES = 32

/** Where the mod reads this project's bridge token: the state home, never the repository. */
function bridgeTokenPath(projectDir: string): string {
  return join(makinaStateHome(), "claude-bridge", repoKey(projectDir), "token")
}

/** Generate and persist this process's bridge token, replacing any earlier one. */
async function issueBridgeToken(projectDir: string): Promise<string> {
  const token = randomBytes(BRIDGE_TOKEN_BYTES).toString("hex")
  const path = bridgeTokenPath(projectDir)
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
  const bridgeToken = await issueBridgeToken(projectDir)
  const queue = createBridgeQueue(() => randomBytes(BRIDGE_BOOT_NONCE_BYTES).toString("hex"))
  const lifecycle = await startClaudeServer(engineConfig(projectDir, bridgeToken), queue, {
    createHost: createClaudeHost,
    serve: serveMcp,
  })
  const controller = new AbortController()
  process.once("SIGINT", () => controller.abort())
  const lines = createInterface({ input: process.stdin, crlfDelay: Number.POSITIVE_INFINITY })
  await lifecycle.run(lines, (line) => process.stdout.write(`${line}\n`), controller.signal)
}

if (import.meta.main) {
  main().catch((error: unknown) => {
    process.stderr.write(`makina claude server failed: ${errorMessage(error)}\n`)
    process.exitCode = 1
  })
}

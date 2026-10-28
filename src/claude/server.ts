#!/usr/bin/env bun
/**
 * Stdio entry of the Claude Code engine, the command `.mcp.json` runs for each
 * session. It issues this process's bridge token, then serves MCP over stdin and
 * stdout until input ends or a stop signal (SIGINT, SIGTERM, SIGHUP) arrives; both end in the lifecycle's one unload.
 */

import { randomBytes } from "node:crypto"
import { mkdir } from "node:fs/promises"
import { dirname, join, resolve } from "node:path"
import process from "node:process"
import { errorMessage } from "../errorMessage.ts"
import { PRIVATE_DIRECTORY_MODE, PRIVATE_FILE_MODE, writeFileAtomic } from "../fsPath.ts"
import { BRIDGE_BOOT_NONCE_BYTES, BRIDGE_TOKEN_RELATIVE_PATH } from "./bridgeProtocol.ts"
import { createBridgeQueue } from "./bridgeQueue.ts"
import type { ClaudeEngineConfig } from "./contract.ts"
import { createClaudeHost } from "./host.ts"
import { startClaudeServer } from "./lifecycle.ts"
import { frameChunks } from "./mcpMessages.ts"
import { serveMcp } from "./mcpServe.ts"

/** Length of the random bridge credential in bytes (256 bits as hex). */
const BRIDGE_TOKEN_BYTES = 32

/** Signals that end the session the way input end does: each one starts the same unload. */
const STOP_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const

/** Plugin root: this file lives at <root>/src/claude, and the mod reads the credential under the root. */
const PLUGIN_ROOT = resolve(import.meta.dir, "..", "..")

/** Generate and persist this process's bridge token under the credential root, replacing any earlier one. */
async function issueBridgeToken(credentialRoot: string): Promise<string> {
  const token = randomBytes(BRIDGE_TOKEN_BYTES).toString("hex")
  const path = join(credentialRoot, BRIDGE_TOKEN_RELATIVE_PATH)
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

/**
 * Serves one session with the bridge credential written under `credentialRoot`. The production entry
 * passes PLUGIN_ROOT; tests pass a scratch root through their own entry, never through the environment.
 */
async function serveSession(credentialRoot: string): Promise<void> {
  const projectDir = Bun.env.CLAUDE_PROJECT_DIR
  if (!projectDir) {
    throw new Error("CLAUDE_PROJECT_DIR is not set")
  }
  const controller = new AbortController()
  // Installed before startup, so a signal during startup still reaches the one unload that run() starts.
  // process.on keeps the handler, so a repeated signal joins the unload already in progress.
  for (const name of STOP_SIGNALS) {
    process.on(name, () => controller.abort())
  }
  const bridgeToken = await issueBridgeToken(credentialRoot)
  const queue = createBridgeQueue(() => randomBytes(BRIDGE_BOOT_NONCE_BYTES).toString("hex"))
  const lifecycle = await startClaudeServer(engineConfig(projectDir, bridgeToken), queue, {
    createHost: createClaudeHost,
    serve: serveMcp,
  })
  // A closed reader makes stdout emit 'error' as well as failing the write callback. Both report to
  // the latest write's failure callback, so neither escapes as an uncaught exception.
  let reportWriteFailure: ((error: unknown) => void) | undefined
  process.stdout.on("error", (error: unknown) => {
    reportWriteFailure?.(error)
  })
  await lifecycle.run(
    frameChunks(process.stdin),
    (line, onFailure) => {
      reportWriteFailure = onFailure
      process.stdout.write(`${line}\n`, (error) => {
        if (error) {
          onFailure(error)
        }
      })
    },
    controller.signal,
  )
  // Release stdin so a pending read cannot keep the process alive after the unload.
  process.stdin.destroy()
}

if (import.meta.main) {
  runSession(PLUGIN_ROOT)
}

/** Runs serveSession and reports a startup failure on stderr with a non-zero exit. */
export function runSession(credentialRoot: string): void {
  serveSession(credentialRoot).catch((error: unknown) => {
    process.stderr.write(`makina claude server failed: ${errorMessage(error)}\n`)
    process.exitCode = 1
  })
}

export { PLUGIN_ROOT }

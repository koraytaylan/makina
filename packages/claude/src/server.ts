#!/usr/bin/env bun
/**
 * Stdio entry of the Claude Code engine, the command the plugin manifest's `mcpServers` runs for each
 * session. It issues this process's bridge token, then serves MCP over stdin and stdout until input ends or a stop signal (SIGINT, SIGTERM, SIGHUP) arrives; both end in the
 * lifecycle's one unload, and a repeated stop signal forces the exit once a bounded drain elapses.
 */

import { resolve } from "node:path"
import process from "node:process"
import { PRODUCT_NAME } from "@makina/core/commandText.ts"
import { errorMessage } from "@makina/core/errorMessage.ts"
import { ROLE_EXECUTABLE } from "@makina/core/roleHomeTrees.ts"
import { createBridgeQueue } from "./bridgeQueue.ts"
import {
  type BridgeCredential,
  issueBridgeCredential,
  removeBridgeCredential,
} from "./bridgeTokenFile.ts"
import type { ClaudeEngineConfig } from "./contract.ts"
import { createClaudeHost } from "./host.ts"
import { type ClaudeServerDeps, startClaudeServer } from "./lifecycle.ts"
import { frameChunks } from "./mcpMessages.ts"
import { serveMcp } from "./mcpServe.ts"
import { roleStateRoot } from "./roleAgentBinding.ts"
import { createRoleBridge } from "./roleBridge.ts"
import { createRoleProcessFactory } from "./roleProcess.ts"
import { createRoleSupervisor } from "./roleProcesses.ts"
import { killOwnedRoleGroups } from "./roleProcessRegistry.ts"
import { rolesRunAsProcesses } from "./roleRuntimeSetting.ts"
import { roleFlags } from "./roleSettings.ts"
import { ROLE_CLOSE_GRACE_MS } from "./sessionRoleProcess.ts"

/** Signals that end the session the way input end does: the first one starts the same unload. */
const STOP_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const

/** Bounded drain a repeated stop signal allows the unload before the process exits regardless. */
const REPEATED_STOP_DRAIN_MS = 5000

/**
 * The stop-signal policy: the first signal calls `onFirstStop`, which starts the unload. The second
 * arms one forced `exit` after `drainMs`, so a stalled drain cannot hold the process past it; later
 * signals join that pending exit. The timer is unref'd, so a drain that finishes exits on its own.
 */
function stopSignalHandler(
  onFirstStop: () => void,
  exit: () => void,
  drainMs = REPEATED_STOP_DRAIN_MS,
): () => void {
  let stops = 0
  return () => {
    stops += 1
    if (stops === 1) {
      onFirstStop()
    } else if (stops === 2) {
      setTimeout(exit, drainMs).unref()
    }
  }
}

/**
 * The forced exit a repeated stop signal arms once its drain is stalled. Role process groups this engine
 * still owns are killed first, so the exit does not leave them running for a later engine to reap.
 */
function forcedExit(stateRoot: string): void {
  killOwnedRoleGroups(stateRoot)
    .catch((error: unknown) => {
      process.stderr.write(
        `${PRODUCT_NAME} claude server could not kill its role processes: ${errorMessage(error)}\n`,
      )
    })
    .finally(() => process.exit())
}

/** Plugin root: this file lives at <root>/packages/claude/src, and the mod reads the credential under the root. */
const PLUGIN_ROOT = resolve(import.meta.dir, "..", "..", "..")

/** Launch configuration Claude Code provides to an MCP server it starts, with this engine's bridge credential. */
function engineConfig(projectDir: string, credential: BridgeCredential): ClaudeEngineConfig {
  return {
    projectDir,
    sessionId: Bun.env.CLAUDE_CODE_SESSION_ID || undefined,
    bridgeToken: credential.token,
    bridgeInstance: credential.instance,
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
  const stateRoot = roleStateRoot()
  // Installed before startup, so a signal during startup still reaches the one unload that run() starts.
  const onStopSignal = stopSignalHandler(
    () => controller.abort(),
    () => forcedExit(stateRoot),
  )
  for (const name of STOP_SIGNALS) {
    process.on(name, onStopSignal)
  }
  const credential = await issueBridgeCredential(credentialRoot, process.pid)
  try {
    await serveWithCredential(projectDir, credential, controller.signal, stateRoot)
  } finally {
    await removeBridgeCredential(credential)
  }
}

/** How this engine runs its roles: as subagents, unless the revert setting puts them back on processes. */
function roleDeps(): Pick<ClaudeServerDeps, "agentRoles" | "createRoleBridge" | "roles"> {
  if (!rolesRunAsProcesses()) {
    return { agentRoles: {} }
  }
  return {
    createRoleBridge,
    roles: createRoleSupervisor({
      createProcess: createRoleProcessFactory(roleFlags),
      executable: ROLE_EXECUTABLE,
      graceMs: ROLE_CLOSE_GRACE_MS,
    }),
  }
}

/** Starts the lifecycle with `credential` and serves stdio until input ends or `stop` aborts. */
async function serveWithCredential(
  projectDir: string,
  credential: BridgeCredential,
  stop: AbortSignal,
  stateRoot: string,
): Promise<void> {
  const queue = createBridgeQueue()
  const lifecycle = await startClaudeServer(engineConfig(projectDir, credential), queue, {
    createHost: createClaudeHost,
    serve: serveMcp,
    roleStateRoot: stateRoot,
    credentialPath: credential.path,
    ...roleDeps(),
  })
  // A closed reader makes stdout emit 'error' as well as failing the write callback. Both report to
  // the latest write's failure callback, so neither escapes as an uncaught exception.
  let reportWriteFailure: ((error: unknown) => void) | undefined
  process.stdout.on("error", (error: unknown) => {
    reportWriteFailure?.(error)
  })
  try {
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
      stop,
    )
  } finally {
    // Release stdin on every exit, including a failed run, so a pending read cannot keep the process alive.
    process.stdin.destroy()
  }
}

if (import.meta.main) {
  runSession(PLUGIN_ROOT)
}

/** Runs serveSession and reports a startup failure on stderr with a non-zero exit. */
export function runSession(credentialRoot: string): void {
  serveSession(credentialRoot).catch((error: unknown) => {
    process.stderr.write(`${PRODUCT_NAME} claude server failed: ${errorMessage(error)}\n`)
    process.exitCode = 1
  })
}

export { PLUGIN_ROOT, stopSignalHandler }

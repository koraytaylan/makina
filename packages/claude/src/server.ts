#!/usr/bin/env bun
/**
 * Entry of the Claude Code engine server: a background process of its own, started detached by the
 * first relay of a Claude Code process and outliving every relay. It loads the engine once, listens
 * on its own Unix socket for relays and for the mod, and ends on its own once its Claude Code
 * process is gone or no relay returned (engineLifetime.ts), or at a stop signal (SIGINT, SIGTERM,
 * SIGHUP). Every ending is the same ordered stop: the engine unloads (stopping running roles and
 * saving final markers while the listener is still open to serve them), the listener closes, and
 * the server's directory is removed. A repeated stop signal forces the exit once a bounded drain elapses.
 * The server writes nothing to its standard streams: a start that fails says so on the ready pipe and
 * in the diagnostics log.
 */

import { closeSync, writeSync } from "node:fs"
import { resolve } from "node:path"
import process from "node:process"
import { PRODUCT_NAME } from "@makina/core/commandText.ts"
import { appendDiagnostic } from "@makina/core/diagnostics.ts"
import { disposeInOrder } from "@makina/core/dispose.ts"
import { errorMessage, refusalReason } from "@makina/core/errorMessage.ts"
import { CLAUDE_CODE_SESSION_ID_KEY, CLAUDE_PROJECT_DIR_KEY } from "@makina/core/externalKeys.ts"
import { hostEnvironment } from "@makina/core/hostEnvironment.ts"
import { pidIsLive } from "@makina/core/lockGuard.ts"
import { isPositiveSafeInteger } from "@makina/core/record.ts"
import { ROLE_EXECUTABLE } from "@makina/core/roleHomeTrees.ts"
import { rolesRunAsProcesses } from "@makina/core/roleRuntimeSetting.ts"
import { createBridgeQueue } from "./bridgeQueue.ts"
import type { ClaudeServerLifecycle } from "./contract.ts"
import {
  claimEndpoint,
  type EngineEndpoint,
  type EngineKey,
  engineRoot,
  releaseEndpoint,
} from "./engineEndpoint.ts"
import { watchLifetime } from "./engineLifetime.ts"
import { type EngineListener, startEngineListener } from "./engineListener.ts"
import { createClaudeHost } from "./host.ts"
import { type ClaudeServerDeps, startClaudeServer } from "./lifecycle.ts"
import { serveMcp } from "./mcpServe.ts"
import { roleStateRoot } from "./roleAgentBinding.ts"
import { createRoleBridge } from "./roleBridge.ts"
import { createRoleProcessFactory } from "./roleProcess.ts"
import { createRoleSupervisor } from "./roleProcesses.ts"
import { killOwnedRoleGroups } from "./roleProcessRegistry.ts"
import { roleFlags } from "./roleSettings.ts"
import { recordFaults } from "./serverFaults.ts"
import { ROLE_CLOSE_GRACE_MS } from "./sessionRoleProcess.ts"

/** Signals that stop the server: the first one starts the ordered stop. */
const STOP_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const

/** Bounded drain a repeated stop signal allows the stop before the process exits regardless. */
const REPEATED_STOP_DRAIN_MS = 5000

/** The one line a server writes on its ready pipe once it listens; any other line is why it could not start. */
const READY_LINE = "ready"

/** Owner named in the aggregated failure of a server's stop. */
const SERVER_STOP_LABEL = "claude engine server"

/**
 * The stop-signal policy: the first signal calls `onFirstStop`, which starts the stop. The second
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
      appendDiagnostic(
        `the ${PRODUCT_NAME} engine server could not kill its role processes: ${errorMessage(error)}`,
      )
    })
    .finally(() => process.exit())
}

/** Plugin root: this file lives at <root>/packages/claude/src. */
const PLUGIN_ROOT = resolve(import.meta.dir, "..", "..", "..")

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

/** What a server is started with: whose Claude Code process and code, its project, and where servers live. */
interface ServerStart {
  readonly key: EngineKey
  /** CLAUDE_PROJECT_DIR of the Claude Code process: the directory the engine is loaded for. */
  readonly projectDir: string
  /** Directory of the engine servers; the production entry passes the state home's. */
  readonly root: string
  /** Aborted by a stop signal. */
  readonly stop: AbortSignal
  /** Called once the server listens. */
  readonly ready: () => void
}

/** Loads the engine for `projectDir`, served at `endpoint`. */
function loadEngine(
  projectDir: string,
  endpoint: EngineEndpoint,
  stateRoot: string,
): Promise<ClaudeServerLifecycle> {
  return startClaudeServer(
    {
      projectDir,
      sessionId: hostEnvironment()[CLAUDE_CODE_SESSION_ID_KEY] || undefined,
      endpoint: { socket: endpoint.socket, credential: endpoint.credential },
    },
    createBridgeQueue(),
    {
      createHost: createClaudeHost,
      serve: serveMcp,
      roleStateRoot: stateRoot,
      endpointDirectory: endpoint.directory,
      ...roleDeps(),
    },
  )
}

/**
 * Serves until a stop signal, or until the lifetime watch ends the server, then stops in order. The
 * endpoint is claimed first and released last, on every path that claimed it.
 */
async function serveEngine(start: ServerStart, stateRoot: string): Promise<void> {
  const { endpoint, token } = await claimEndpoint(start.root, start.key, process.pid)
  const stopping = new AbortController()
  const stop = (): void => stopping.abort()
  start.stop.addEventListener("abort", stop, { once: true })
  let engine: ClaudeServerLifecycle | undefined
  let listener: EngineListener | undefined
  const lifetime = watchLifetime({
    claudePid: start.key.claudePid,
    isLive: pidIsLive,
    end: (reason) => {
      appendDiagnostic(`the ${PRODUCT_NAME} engine server ${process.pid} ended: ${reason}`)
      stop()
    },
  })
  try {
    engine = await loadEngine(start.projectDir, endpoint, stateRoot)
    listener = await startEngineListener({ endpoint, token, engine, onRelays: lifetime.relays })
    lifetime.listening()
    start.ready()
    if (!(stopping.signal.aborted || start.stop.aborted)) {
      await new Promise<void>((settle) => {
        stopping.signal.addEventListener("abort", () => settle(), { once: true })
      })
    }
  } finally {
    lifetime.stop()
    await disposeInOrder(
      [
        async () => {
          listener?.beginDrain()
          await engine?.unload()
        },
        async () => {
          await listener?.close()
        },
        () => releaseEndpoint(endpoint),
      ],
      SERVER_STOP_LABEL,
    )
  }
}

/** Writes one line on the ready pipe and closes it; a pipe that is gone or was never given is not an error. */
function reportOnReadyPipe(fd: number | undefined, line: string): void {
  if (fd === undefined) {
    return
  }
  try {
    writeSync(fd, `${line}\n`)
    closeSync(fd)
  } catch {
    // The relay that waited on this pipe is gone; the server serves the next one all the same.
  }
}

/** The positive integer an argument spells, or undefined. */
function integerArgument(text: string | undefined): number | undefined {
  const value = Number(text)
  if (text === undefined || !isPositiveSafeInteger(value)) {
    return undefined
  }
  return value
}

/**
 * Runs the server for the Claude Code process `argv` names, reporting on the ready pipe it names,
 * when it names one. A start that fails is reported there and in the diagnostics log, and exits 1;
 * one that lacks its Claude Code process or its project fails before anything is written to disk.
 * A stop that fails after the server listened is logged as that, and exits 1 too.
 */
async function runServer(argv: readonly string[], root: string = engineRoot()): Promise<void> {
  const claudePid = integerArgument(argv[0])
  const readyFd = integerArgument(argv[1])
  const reported = { ready: false }
  const stateRoot = roleStateRoot()
  const controller = new AbortController()
  const onStopSignal = stopSignalHandler(
    () => controller.abort(),
    () => forcedExit(stateRoot),
  )
  for (const name of STOP_SIGNALS) {
    process.on(name, onStopSignal)
  }
  recordFaults()
  try {
    const projectDir = hostEnvironment()[CLAUDE_PROJECT_DIR_KEY]
    if (claudePid === undefined) {
      throw new Error("the Claude Code process id is missing from the arguments")
    }
    if (!projectDir) {
      throw new Error(`${CLAUDE_PROJECT_DIR_KEY} is not set`)
    }
    await serveEngine(
      {
        key: { claudePid, pluginRoot: PLUGIN_ROOT },
        projectDir,
        root,
        stop: controller.signal,
        ready: () => {
          reported.ready = true
          reportOnReadyPipe(readyFd, READY_LINE)
        },
      },
      stateRoot,
    )
  } catch (error) {
    const cause = refusalReason(errorMessage(error))
    if (reported.ready) {
      appendDiagnostic(
        `the ${PRODUCT_NAME} engine server ${process.pid} did not stop cleanly: ${cause}`,
      )
    } else {
      const failure = `the ${PRODUCT_NAME} engine server could not start: ${cause}`
      appendDiagnostic(failure)
      reportOnReadyPipe(readyFd, failure)
    }
    process.exitCode = 1
  }
}

if (import.meta.main) {
  // Awaited by nothing: the process ends when the server's stop has run and nothing is left open.
  runServer(process.argv.slice(2)).finally(() => process.exit())
}

export { PLUGIN_ROOT, READY_LINE, stopSignalHandler }

/**
 * Server lifecycle of the Claude Code engine: one startMakina load per MCP server process, the
 * reaping of role processes an earlier engine left behind before any run is adopted, the roles (as
 * agents, or under the revert setting as processes with their bridge), the token-checked bridge and
 * core tool router, and one idempotent unload shared by input end, the stop signal and a failed reply
 * write. The unload writes every role agent's stop marker first, since the engine has about half a
 * second before it is killed and the mod goes before it does; it drains role processes while the
 * role bridge still serves them, then closes the bridge and the bridge queue.
 */

import { readdir } from "node:fs/promises"
import { join } from "node:path"
import { appendDiagnostic } from "@makina/core/diagnostics.ts"
import { disposeInOrder, failAfterCleanup } from "@makina/core/dispose.ts"
import { errorMessage } from "@makina/core/errorMessage.ts"
import { unlessMissing } from "@makina/core/fsPath.ts"
import { ignoreRejection } from "@makina/core/noop.ts"
import { startMakina } from "@makina/core/plugin.ts"
import { forEachSequentially } from "@makina/core/sequential.ts"
import type { BridgeProducer } from "./bridgeQueue.ts"
import { createCallAdmission } from "./callAdmission.ts"
import type {
  ClaudeEngineConfig,
  ClaudeHostParts,
  ClaudeServerLifecycle,
  CreateClaudeHost,
  LineWriter,
  McpToolDefinition,
} from "./contract.ts"
import { bindRoles, startRoleAgents } from "./lifecycleRoles.ts"
import { waitForMainModel } from "./mainModelWait.ts"
import type { serveMcp } from "./mcpServe.ts"
import type { RoleAgentOptions } from "./roleAgentState.ts"
import type { RoleAgents } from "./roleAgents.ts"
import { createRoleChannel } from "./roleChannel.ts"
import type { RoleBridge } from "./roleContract.ts"
import type { RoleSupervisor } from "./roleProcesses.ts"
import { reapRecordedRoleProcess } from "./roleProcessRegistry.ts"
import {
  createMainSessionFacts,
  createRoleCredentials,
  type MainSessionFactsStore,
  type RoleCredentials,
} from "./roleRegistry.ts"
import { removeOrphanState } from "./roleStateOwner.ts"
import { recordRunEvent } from "./runEvents.ts"
import { untilStopped } from "./stopInput.ts"
import { toMcpTool } from "./toolMapping.ts"
import { type RouterContext, serverRouter } from "./toolRouter.ts"

/** Owner named in the aggregated failure of server startup or unload cleanup. */
const SERVER_CLEANUP_LABEL = "claude server"

/**
 * Reaps every role state directory's recorded process at engine start, before any saved run is adopted, and
 * removes the directories a dead engine owned. A record that cannot be verified is logged and kept, with its
 * directory; the other records are still reaped.
 */
async function reapOrphanRoles(stateRoot: string): Promise<void> {
  const entries = (await unlessMissing(readdir(stateRoot, { withFileTypes: true }))) ?? []
  await forEachSequentially(
    entries.filter((entry) => entry.isDirectory()),
    (entry) =>
      reapOrphanRole(join(stateRoot, entry.name)).catch((error: unknown) =>
        appendDiagnostic(`role state ${entry.name} could not be reaped: ${errorMessage(error)}`),
      ),
  )
}

/** Reaps a role process a dead engine left, then removes its state directory when that engine owned it. */
async function reapOrphanRole(stateDir: string): Promise<void> {
  if ((await reapRecordedRoleProcess(stateDir)) === "owned") {
    return
  }
  await removeOrphanState(stateDir)
}

/** Everything a server lifecycle needs beyond the config and the bridge queue. */
interface ClaudeServerDeps {
  readonly createHost: CreateClaudeHost
  /** The MCP stdio loop; it serves framed lines through the router until input ends or the signal aborts. */
  readonly serve: typeof serveMcp
  /** Bound on a resume's wait for the main session's model; tests shorten it. */
  readonly mainModelWaitMs?: number
  /** Directory whose per-role subdirectories hold the pid records reaped, and the dead engines' directories removed, before adoption; absent reaps nothing. */
  readonly roleStateRoot?: string
  /** The main session's bridge credential file, which role shells and reads must never reach. */
  readonly credentialPath?: string
  /**
   * Starts the role bridge, serving the tools `definitions` returns at each role registration; absent
   * when the engine serves no roles (its tests and headless startup), so no bridge listens.
   */
  readonly createRoleBridge?: (definitions: () => readonly McpToolDefinition[]) => RoleBridge
  /**
   * The role supervisor, for roles as processes. Absent, and with no `agentRoles` either, this engine
   * drives no role and adopts no saved run, since it could not drive one.
   */
  readonly roles?: RoleSupervisor
  /** Runs roles as subagents of the session; needs `roleStateRoot`. */
  readonly agentRoles?: Pick<RoleAgentOptions, "timing" | "checkStart">
}

/** Unload is idempotent: the first call runs the ordered teardown, later calls share its promise. */
function unloadOnce(steps: readonly (() => Promise<unknown>)[]): () => Promise<void> {
  let unloading: Promise<void> | undefined
  return () => {
    unloading ??= disposeInOrder(steps, SERVER_CLEANUP_LABEL)
    return unloading
  }
}

/**
 * Serves one input stream until it ends or the signal aborts. Input end, the signal and a failed reply
 * write all abort in-flight core calls and then unload once; a write failure is rethrown after unload.
 */
async function serveUntilStopped(
  session: Pick<ClaudeServerDeps, "serve"> & {
    readonly context: RouterContext
    readonly unload: () => Promise<void>
  },
  input: Parameters<ClaudeServerLifecycle["run"]>[0],
  output: LineWriter,
  signal: AbortSignal,
): Promise<void> {
  const { serve, context, unload } = session
  const stop = new AbortController()
  const endInput = (): void => {
    stop.abort()
    ignoreRejection(unload())
  }
  const writes: { failure?: { readonly error: unknown } } = {}
  const failWrite = (error: unknown): void => {
    writes.failure ??= { error }
    endInput()
  }
  const guardedOutput = (line: string): void => {
    try {
      output(line, failWrite)
    } catch (error) {
      failWrite(error)
    }
  }
  if (signal.aborted) {
    endInput()
  } else {
    signal.addEventListener("abort", endInput, { once: true })
  }
  try {
    await serve(
      untilStopped(input, stop.signal, endInput),
      guardedOutput,
      stop.signal,
      serverRouter(context, stop.signal),
    )
  } catch (error) {
    return failAfterCleanup(error, [unload], SERVER_CLEANUP_LABEL)
  } finally {
    signal.removeEventListener("abort", endInput)
  }
  await unload()
  if (writes.failure !== undefined) {
    throw new Error(
      `the Claude Code server could not send an answer: ${errorMessage(writes.failure.error)}`,
    )
  }
}

/** Stops the roles, if this engine has any; a drain waits for each role's close. */
async function drainRoles(roles: RoleSupervisor | undefined): Promise<void> {
  await roles?.drain()
}

/** The router's state for one engine: its config, host parts, bridge credential, queue, facts and call lanes. */
function routerContext(
  config: ClaudeEngineConfig,
  parts: ClaudeHostParts,
  queue: BridgeProducer,
  roles: Pick<LoadedEngine, "agents" | "credentials"> & { readonly facts: MainSessionFactsStore },
): RouterContext {
  // With roles as processes no agent is this engine's, so a turn end reaching this channel names something it never admitted.
  const orphanChannel = createRoleChannel(queue, (turn) => {
    ignoreRejection(appendDiagnostic(`role agent ${turn.agentId} ended a turn nothing admitted`))
  })
  const { agents, facts, credentials } = roles
  return {
    config,
    parts,
    bridge: {
      token: config.bridgeToken,
      instance: config.bridgeInstance,
      queue,
      commands: parts.commands,
      facts,
      command: { projectDir: config.projectDir, sessionId: config.sessionId },
      roleEvent: agents?.receiveEvent ?? orphanChannel.receive,
    },
    admission: createCallAdmission(),
    roles: credentials,
  }
}

/** What one engine's load built: its host parts, its unload, and its roles' credentials and agents. */
interface LoadedEngine {
  readonly parts: ClaudeHostParts
  readonly unloadMakina: () => Promise<void>
  readonly credentials: RoleCredentials
  readonly agents: RoleAgents | undefined
}

/** Reaps what an earlier engine left, then loads Makina; a load that fails closes the bridge queue. */
async function loadEngine(
  config: ClaudeEngineConfig,
  queue: BridgeProducer,
  deps: ClaudeServerDeps,
  facts: MainSessionFactsStore,
): Promise<LoadedEngine> {
  try {
    if (deps.roleStateRoot !== undefined) {
      recordRunEvent("Reaping role processes left by an earlier engine.")
      await reapOrphanRoles(deps.roleStateRoot)
    }
    const parts = deps.createHost(config)
    const credentials = createRoleCredentials()
    const agents = startRoleAgents(deps, queue, credentials)
    const unloadMakina = await startMakina({
      ...parts.host,
      resumesSavedRuns: deps.roles !== undefined || agents !== undefined,
      ...(agents !== undefined && {
        beforeAdoption: agents.sweep,
        beforeResume: (signal: AbortSignal) =>
          waitForMainModel(facts.current, signal, deps.mainModelWaitMs),
      }),
    })
    return { parts, unloadMakina, credentials, agents }
  } catch (error) {
    return failAfterCleanup(error, [() => queue.close()], SERVER_CLEANUP_LABEL)
  }
}

/**
 * Load Makina for one Claude Code session and return its lifecycle. Each session runs its own engine
 * process, so a successor waits on the run lock, not on a predecessor's drain. A failed startup
 * releases what it built, and the bridge queue closes on every failure.
 */
async function startClaudeServer(
  config: ClaudeEngineConfig,
  queue: BridgeProducer,
  deps: ClaudeServerDeps,
): Promise<ClaudeServerLifecycle> {
  const facts = createMainSessionFacts()
  const { parts, unloadMakina, credentials, agents } = await loadEngine(config, queue, deps, facts)
  let bridge: RoleBridge | undefined
  let unbindRuntime: () => void
  try {
    bridge = deps.createRoleBridge?.(() => parts.tools().map(toMcpTool))
    // Bound before any role can be prompted; the session API reads it at each call, so no turn runs earlier.
    unbindRuntime = bindRoles(deps, { agents, bridge, mainFacts: facts.current, parts, queue })
  } catch (error) {
    return failAfterCleanup(
      error,
      [
        () => unloadMakina(),
        async () => {
          await bridge?.close()
        },
        () => queue.close(),
      ],
      SERVER_CLEANUP_LABEL,
    )
  }
  const context = routerContext(config, parts, queue, { facts, credentials, agents })
  // The stop markers come first and alone reach a role agent for certain. The rest mirrors plugin.ts:
  // lifetime end, abort, settle, planning, repairs, and the sessions (which end their roles) inside
  // unloadMakina. Then the runtime is unbound, the roles drain while the bridge still serves them, the
  // bridge closes, and the queue closes last, after the drain's reports.
  const unload = unloadOnce([
    async () => {
      await agents?.markStopped()
    },
    () => unloadMakina(),
    () => {
      agents?.close()
      return Promise.resolve()
    },
    () => {
      unbindRuntime()
      return Promise.resolve()
    },
    () => drainRoles(deps.roles),
    async () => {
      await bridge?.close()
    },
    () => queue.close(),
  ])
  return {
    run: (input, output, signal) =>
      serveUntilStopped({ serve: deps.serve, context, unload }, input, output, signal),
  }
}

export type { ClaudeServerDeps }
export { reapOrphanRoles, startClaudeServer }

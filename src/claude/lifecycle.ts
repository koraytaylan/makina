/**
 * Server lifecycle of the Claude Code engine: one startMakina load per MCP server process, the
 * reaping of role processes an earlier engine left behind before any run is adopted, the role
 * bridge, the token-checked bridge and core tool router, and one idempotent unload shared by input
 * end, the stop signal and a failed reply write. The unload drains the roles while the role bridge
 * still serves them, then closes the bridge and the bridge queue.
 */

import { disposeInOrder, failAfterCleanup } from "../dispose.ts"
import { errorMessage } from "../errorMessage.ts"
import { ignoreRejection } from "../noop.ts"
import { startMakina } from "../plugin.ts"
import { createCallAdmission } from "./callAdmission.ts"
import type {
  BridgeQueue,
  ClaudeEngineConfig,
  ClaudeHostParts,
  ClaudeServerLifecycle,
  CreateClaudeHost,
  McpToolDefinition,
} from "./contract.ts"
import type { serveMcp } from "./mcpServe.ts"
import type { RoleBridge } from "./roleContract.ts"
import type { RoleSupervisor } from "./roleProcesses.ts"
import { reapOrphanRoles } from "./roleProcessRegistry.ts"
import { untilStopped } from "./stopInput.ts"
import { toMcpTool } from "./toolMapping.ts"
import { type RouterContext, serverRouter } from "./toolRouter.ts"

/** Owner named in the aggregated failure of server startup or unload cleanup. */
const SERVER_CLEANUP_LABEL = "claude server"

/** Everything a server lifecycle needs beyond the config and the bridge queue. */
interface ClaudeServerDeps {
  readonly createHost: CreateClaudeHost
  /** The MCP stdio loop; it serves framed lines through the router until input ends or the signal aborts. */
  readonly serve: typeof serveMcp
  /** Directory whose per-role subdirectories hold the pid records reaped before adoption; absent reaps nothing. */
  readonly roleStateRoot?: string
  /**
   * Starts the role bridge, serving the tools `definitions` returns at each role registration; absent
   * when the engine serves no roles (its tests and headless startup), so no bridge listens.
   */
  readonly createRoleBridge?: (definitions: () => readonly McpToolDefinition[]) => RoleBridge
  /**
   * The role supervisor. Absent when this engine has no role process driver: it then drives no role
   * and adopts no saved run, since it could not drive one.
   */
  readonly roles?: RoleSupervisor
}

/** The loaded host of one lifecycle: its parts and the unload startMakina returned. */
interface LoadedHost {
  readonly parts: ClaudeHostParts
  readonly unloadMakina: () => Promise<void>
}

/** The reply writer the MCP loop drives, as the lifecycle contract types it. */
type LineWriter = Parameters<ClaudeServerLifecycle["run"]>[1]

/**
 * Reaps orphan roles, then loads Makina for this session. Adoption follows the role driver: with no
 * driver this engine could not drive an adopted run, so startup adopts none.
 */
async function loadHost(config: ClaudeEngineConfig, deps: ClaudeServerDeps): Promise<LoadedHost> {
  if (deps.roleStateRoot !== undefined) {
    await reapOrphanRoles(deps.roleStateRoot)
  }
  const parts = deps.createHost(config)
  const unloadMakina = await startMakina({
    ...parts.host,
    resumesSavedRuns: deps.roles !== undefined,
  })
  return { parts, unloadMakina }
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
    throw new Error(`claude server could not write a reply: ${errorMessage(writes.failure.error)}`)
  }
}

/** Stops the roles, if this engine has any; a drain waits for each role's close. */
async function drainRoles(roles: RoleSupervisor | undefined): Promise<void> {
  await roles?.drain()
}

/**
 * Load Makina for one Claude Code session and return its lifecycle. Each session runs its own engine
 * process, so a successor waits on the run lock, not on a predecessor's drain. A failed startup
 * releases what it built, and the bridge queue closes on every failure.
 */
async function startClaudeServer(
  config: ClaudeEngineConfig,
  queue: BridgeQueue,
  deps: ClaudeServerDeps,
): Promise<ClaudeServerLifecycle> {
  let loaded: LoadedHost
  try {
    loaded = await loadHost(config, deps)
  } catch (error) {
    return failAfterCleanup(error, [() => queue.close()], SERVER_CLEANUP_LABEL)
  }
  const { parts, unloadMakina } = loaded
  let bridge: RoleBridge | undefined
  try {
    bridge = deps.createRoleBridge?.(() => parts.tools().map(toMcpTool))
  } catch (error) {
    return failAfterCleanup(
      error,
      [() => unloadMakina(), () => queue.close()],
      SERVER_CLEANUP_LABEL,
    )
  }
  const context: RouterContext = {
    config,
    parts,
    bridge: { token: config.bridgeToken, queue, commands: parts.commands },
    admission: createCallAdmission(),
  }
  // Unload order mirrors plugin.ts: lifetime end, abort, settle, planning, repairs, drain and sessions
  // inside unloadMakina. Roles then drain while the bridge still serves them, the bridge closes, and
  // the queue closes last, after the drain's reports.
  const unload = unloadOnce([
    () => unloadMakina(),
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
export { startClaudeServer }

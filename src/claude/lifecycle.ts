/**
 * Server lifecycle of the Claude Code engine: one startMakina load per MCP server
 * process, the token-checked bridge and core tool router, and one idempotent unload
 * shared by input end, the stop signal and a failed reply write.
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
} from "./contract.ts"
import type { serveMcp } from "./mcpServe.ts"
import { untilStopped } from "./stopInput.ts"
import { type BridgeContext, type RouterContext, serverRouter } from "./toolRouter.ts"

/** Owner named in the aggregated failure of server startup or unload cleanup. */
const SERVER_CLEANUP_LABEL = "claude server"

/** Everything a server lifecycle needs beyond the config and the bridge queue. */
interface ClaudeServerDeps {
  readonly createHost: CreateClaudeHost
  /** The MCP stdio loop; it serves framed lines through the router until input ends or the signal aborts. */
  readonly serve: typeof serveMcp
}

/**
 * Load Makina for one Claude Code session and return its lifecycle. Each session runs its own
 * engine process, so a successor waits on the run lock, not on a predecessor's drain. A failed
 * startup releases the queue.
 */
async function startClaudeServer(
  config: ClaudeEngineConfig,
  queue: BridgeQueue,
  deps: ClaudeServerDeps,
): Promise<ClaudeServerLifecycle> {
  let parts: ClaudeHostParts
  let unloadMakina: () => Promise<void>
  try {
    parts = deps.createHost(config)
    unloadMakina = await startMakina(parts.host)
  } catch (error) {
    return failAfterCleanup(error, [() => queue.close()], SERVER_CLEANUP_LABEL)
  }
  const bridge: BridgeContext = { token: config.bridgeToken, queue, commands: parts.commands }
  const context: RouterContext = { config, parts, bridge, admission: createCallAdmission() }
  // Unload order mirrors plugin.ts: lifetime end, abort, settle, planning, repairs, drain and
  // sessions last (inside unloadMakina); the bridge queue closes last, after the drain's reports.
  let unloading: Promise<void> | undefined
  const unload = (): Promise<void> => {
    if (unloading === undefined) {
      unloading = disposeInOrder([() => unloadMakina(), () => queue.close()], SERVER_CLEANUP_LABEL)
    }
    return unloading
  }
  return {
    run: async (input, output, signal) => {
      // Input end, the signal and a failed write all abort in-flight core calls, then unload once.
      const stop = new AbortController()
      const endInput = (): void => {
        stop.abort()
        ignoreRejection(unload())
      }
      let writeFailure: { readonly error: unknown } | undefined
      const failWrite = (error: unknown): void => {
        writeFailure ??= { error }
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
        await deps.serve(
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
      if (writeFailure !== undefined) {
        throw new Error(
          `claude server could not write a reply: ${errorMessage(writeFailure.error)}`,
        )
      }
    },
  }
}

export { startClaudeServer }

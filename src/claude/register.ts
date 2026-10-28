/**
 * Makina's Claude Code mod. It starts the bridge loop on session.start and aborts
 * it on session.end; every decision stays in the engine. This module is loaded by
 * Claude's own loader, so it imports only relative modules and type declarations.
 */

import type { BridgeJson, HostRequest } from "./bridgeProtocol.ts"
import { type ModLoopPorts, runModLoop } from "./modLoop.ts"
import type { ModHookContext, Register } from "./modTypes.js"

/** MCP server key in .mcp.json; the mod calls it as `plugin:<plugin name>:<key>`. */
const MAKINA_MCP_SERVER_KEY = "makina"

/** Bridge credential, relative to the plugin root; the engine writes it before the loop starts. */
const BRIDGE_TOKEN_RELATIVE_PATH = ".makina/bridge-token"

/** Transcript line prefix for everything the mod shows the person. */
const MOD_LOG_PREFIX = "makina"

/** Starts one bridge loop; a failure that escapes the loop is shown to the person. */
function startLoop($: ModHookContext, signal: AbortSignal): void {
  runModLoop({ loopId: crypto.randomUUID(), ports: bridgePorts($), signal }).catch(
    (error: unknown) => {
      $.ui.log(`${MOD_LOG_PREFIX}: bridge loop stopped: ${String(error)}`, { to: "transcript" })
    },
  )
}

/** Wires the loop to the plugin's MCP server, the credential file, the clock and the transcript. */
function bridgePorts($: ModHookContext): ModLoopPorts {
  const server = `plugin:${$.plugin.name}:${MAKINA_MCP_SERVER_KEY}`
  return {
    poll: (args) => $.mcp.call(server, "host_poll", { ...args }),
    reply: (args) => $.mcp.call(server, "host_reply", { ...args }),
    apply: (request) => applyRequest($, request),
    sleep: (ms, signal) => sleepFor($, ms, signal),
    readToken: () => readBridgeToken($),
    report: (message) => {
      $.ui.log(`${MOD_LOG_PREFIX}: ${message}`, { to: "transcript" })
    },
  }
}

/**
 * Shows one host request on the transcript. The UI and report kinds get their own
 * surfaces in later phases; until then the effect is this visible line.
 */
function applyRequest($: ModHookContext, request: HostRequest): BridgeJson {
  $.ui.log(`${MOD_LOG_PREFIX} ${request.kind}: ${JSON.stringify(request.payload)}`, {
    to: "transcript",
  })
  return { handledBy: "makina-mod", kind: request.kind }
}

/** Resolves after `ms`, or as soon as `signal` aborts, cancelling the clock timer. */
function sleepFor($: ModHookContext, ms: number, signal: AbortSignal): Promise<void> {
  return new Promise<void>((resolve) => {
    if (signal.aborted) {
      resolve()
      return
    }
    const finish = (): void => {
      timer.cancel()
      signal.removeEventListener("abort", finish)
      resolve()
    }
    const timer = $.clock.after(ms, finish)
    signal.addEventListener("abort", finish, { once: true })
  })
}

/** Reads the credential the engine wrote; an empty file is an unusable credential. */
async function readBridgeToken($: ModHookContext): Promise<string> {
  const token = (await $.fs.read(`${$.plugin.root}/${BRIDGE_TOKEN_RELATIVE_PATH}`)).trim()
  if (token === "") {
    throw new Error("bridge credential file is empty")
  }
  return token
}

export const register: Register = (on) => {
  const unload = new AbortController()
  let started = false
  on("session.start", ($, e, next) => {
    if (!started) {
      started = true
      startLoop($, unload.signal)
    }
    return next(e)
  })
  on("session.end", (_$, e, next) => {
    unload.abort()
    return next(e)
  })
}

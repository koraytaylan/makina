/**
 * The engine server's listener: one Unix socket that carries Claude Code's MCP traffic from each
 * relay, the mod's bridge calls, and the stream on which the queued requests are pushed to the mod.
 * Every request presents the server's bearer credential before anything else of it is read; the
 * socket lies in a directory private to the user and outside every role's sandbox besides.
 */

import { chmod } from "node:fs/promises"
import { appendDiagnostic } from "@makina/core/diagnostics.ts"
import { asRefusal, errorMessage } from "@makina/core/errorMessage.ts"
import { PRIVATE_FILE_MODE } from "@makina/core/fsPath.ts"
import { parseJsonText } from "@makina/core/jsonSpans.ts"
import type { Server, ServerWebSocket } from "bun"
import { isBridgeCallName } from "./bridgeGuards.ts"
import {
  ATTACH_SUPERSEDED_CODE,
  AUTHORIZATION_HEADER,
  BRIDGE_CALL_PATH,
  BRIDGE_COMMAND_CALL,
  bridgeRefusal,
  ENGINE_ATTACH_PATH,
  ENGINE_MCP_PATH,
  MAX_BRIDGE_BODY_BYTES,
} from "./bridgeProtocol.ts"
import type { SubscriptionEnd } from "./bridgeQueueState.ts"
import { type ClaudeServerLifecycle, type LineWriter, MAX_MCP_LINE_BYTES } from "./contract.ts"
import type { EngineEndpoint } from "./engineEndpoint.ts"
import { frameChunks } from "./mcpMessages.ts"
import { bearerMatches, UNAUTHORIZED_MESSAGE } from "./roleRegistry.ts"

/** HTTP statuses the listener answers with. */
const STATUS = {
  ok: 200,
  unauthorized: 401,
  notFound: 404,
  methodNotAllowed: 405,
  serviceUnavailable: 503,
} as const

/** What `send` returns for a message the connection dropped. */
const SEND_DROPPED = 0

/** The code a normal close carries. */
const NORMAL_CLOSE_CODE = 1000

/** The close code each end of a subscription gives the attach stream. */
const SUBSCRIPTION_END_CODES: Readonly<Record<SubscriptionEnd, number>> = {
  superseded: ATTACH_SUPERSEDED_CODE,
  closed: NORMAL_CLOSE_CODE,
}

/** The two streams a connection can be upgraded to. */
type StreamPath = typeof ENGINE_MCP_PATH | typeof ENGINE_ATTACH_PATH

/** What one stream connection holds once it is open: how its messages are taken and how its part ends. */
interface StreamData {
  readonly path: StreamPath
  feed?: (chunk: Uint8Array) => void
  release?: () => void
}

/** What a listener serves and reports. */
interface EngineListenerOptions {
  readonly endpoint: EngineEndpoint
  readonly token: string
  readonly engine: Pick<ClaudeServerLifecycle, "serve" | "bridgeCall" | "subscribe">
  /** Told the number of connected relays each time it changes. */
  readonly onRelays: (count: number) => void
}

/** A listening engine server. */
interface EngineListener {
  /** Rejects new MCP upgrades and `host_command` calls while closing active MCP relays; attach/replies stay open. */
  readonly beginDrain: () => void
  /** Stops listening and closes every connection, which aborts the calls each MCP connection has in flight. */
  readonly close: () => Promise<void>
}

/** A JSON answer. */
function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  })
}

/** A byte stream fed piece by piece: what a relay's messages become for the MCP loop. */
function byteChannel(): {
  readonly bytes: ReadableStream<Uint8Array>
  readonly push: (chunk: Uint8Array) => void
  readonly end: () => void
} {
  const holder: { controller?: ReadableStreamDefaultController<Uint8Array> } = {}
  let ended = false
  const bytes = new ReadableStream<Uint8Array>({
    start: (controller) => {
      holder.controller = controller
    },
    cancel: () => {
      ended = true
    },
  })
  return {
    bytes,
    push: (chunk) => {
      if (ended || holder.controller === undefined) {
        return
      }
      try {
        holder.controller.enqueue(chunk)
      } catch {
        ended = true
      }
    },
    end: () => {
      if (ended) {
        return
      }
      ended = true
      try {
        holder.controller?.close()
      } catch {
        // Stream consumer already closed or cancelled.
      }
    },
  }
}

/**
 * Serves one relay's MCP traffic through the engine until the connection closes. The connection's
 * end aborts the calls it has in flight; the engine stays loaded for the next relay.
 */
function serveRelay(
  ws: ServerWebSocket<StreamData>,
  engine: EngineListenerOptions["engine"],
): void {
  const channel = byteChannel()
  const stop = new AbortController()
  ws.data.feed = channel.push
  ws.data.release = () => {
    channel.end()
    stop.abort()
  }
  const write: LineWriter = (line, onFailure) => {
    if (ws.send(line) === SEND_DROPPED) {
      onFailure(new Error("the connection to Claude Code dropped the answer"))
    }
  }
  engine
    .serve(frameChunks(channel.bytes), write, stop.signal)
    .catch((error: unknown) => {
      appendDiagnostic(`an MCP connection of the engine server failed: ${errorMessage(error)}`)
    })
    .finally(() => ws.close())
}

/** Attaches the mod's stream to the bridge queue: each queued request is pushed as one message. */
function attachMod(ws: ServerWebSocket<StreamData>, engine: EngineListenerOptions["engine"]): void {
  ws.data.release = engine.subscribe({
    push: (request) => {
      if (ws.send(JSON.stringify(request)) === SEND_DROPPED) {
        appendDiagnostic("the attach stream to the mod dropped a pushed request; closing stream")
        ws.close()
      }
    },
    end: (reason) => {
      ws.close(SUBSCRIPTION_END_CODES[reason], reason)
    },
  })
}

/** Answers one bridge call: its body is read as JSON, and anything else is left for the call to refuse. */
async function answerBridgeCall(
  request: Request,
  pathname: string,
  engine: EngineListenerOptions["engine"],
  isDraining: () => boolean,
): Promise<Response> {
  const name = pathname.slice(BRIDGE_CALL_PATH.length)
  if (!isBridgeCallName(name)) {
    return jsonResponse(
      STATUS.notFound,
      bridgeRefusal("invalid-arguments", asRefusal("the engine server has no such call")),
    )
  }
  if (request.method !== "POST") {
    return jsonResponse(
      STATUS.methodNotAllowed,
      bridgeRefusal("invalid-arguments", asRefusal(`${name} takes a POST`)),
    )
  }
  if (isDraining() && name === BRIDGE_COMMAND_CALL) {
    return jsonResponse(
      STATUS.serviceUnavailable,
      bridgeRefusal("closed", asRefusal("the engine server is stopping")),
    )
  }
  return jsonResponse(STATUS.ok, await engine.bridgeCall(name, parseJsonText(await request.text())))
}

/**
 * Answers one request. The credential is checked first, in constant time, so nothing else of an
 * unauthorized request is read. A stream path is upgraded, and anything else is a bridge call.
 */
function answer(
  request: Request,
  server: Server<StreamData>,
  options: EngineListenerOptions,
  isDraining: () => boolean,
): Response | undefined | Promise<Response> {
  if (!bearerMatches(request.headers.get(AUTHORIZATION_HEADER), options.token)) {
    return jsonResponse(STATUS.unauthorized, bridgeRefusal("unauthorized", UNAUTHORIZED_MESSAGE))
  }
  const { pathname } = new URL(request.url)
  if (pathname === ENGINE_MCP_PATH || pathname === ENGINE_ATTACH_PATH) {
    if (isDraining() && pathname === ENGINE_MCP_PATH) {
      return jsonResponse(
        STATUS.serviceUnavailable,
        bridgeRefusal("closed", asRefusal("the engine server is stopping")),
      )
    }
    if (server.upgrade(request, { data: { path: pathname } })) {
      return
    }
    return jsonResponse(
      STATUS.notFound,
      bridgeRefusal("invalid-arguments", asRefusal(`${pathname} takes a stream`)),
    )
  }
  if (pathname.startsWith(BRIDGE_CALL_PATH)) {
    return answerBridgeCall(request, pathname, options.engine, isDraining)
  }
  return jsonResponse(
    STATUS.notFound,
    bridgeRefusal("invalid-arguments", asRefusal("the engine server has no such path")),
  )
}

/**
 * Listens on the endpoint's socket, which is made private to the user before the listener is
 * returned. The engine must be loaded: a relay may connect the moment the socket exists.
 */
async function startEngineListener(options: EngineListenerOptions): Promise<EngineListener> {
  const relays = new Set<ServerWebSocket<StreamData>>()
  let draining = false
  const isDraining = (): boolean => draining
  const serving = {
    unix: options.endpoint.socket,
    // A command may take minutes to answer, so no connection is closed for being quiet.
    idleTimeout: 0,
    maxRequestBodySize: MAX_BRIDGE_BODY_BYTES,
    fetch: (request: Request, listening: Server<StreamData>) =>
      answer(request, listening, options, isDraining),
    websocket: {
      // A peer that ends closes its socket, which the kernel reports at once; no ping is needed to notice.
      idleTimeout: 0,
      maxPayloadLength: MAX_MCP_LINE_BYTES,
      open: (ws: ServerWebSocket<StreamData>) => {
        if (ws.data.path === ENGINE_ATTACH_PATH) {
          attachMod(ws, options.engine)
          return
        }
        if (draining) {
          ws.close(NORMAL_CLOSE_CODE, "engine stopping")
          return
        }
        relays.add(ws)
        options.onRelays(relays.size)
        serveRelay(ws, options.engine)
      },
      message: (ws: ServerWebSocket<StreamData>, message: string | Buffer) => {
        if (typeof message !== "string") {
          ws.data.feed?.(message)
        }
      },
      close: (ws: ServerWebSocket<StreamData>) => {
        ws.data.release?.()
        if (relays.delete(ws)) {
          options.onRelays(relays.size)
        }
      },
    },
  }
  // Bun honours `idleTimeout` on a Unix socket; its types name it for a port alone.
  const server = Bun.serve(serving as unknown as Bun.Serve.Options<StreamData, never>)
  try {
    await chmod(options.endpoint.socket, PRIVATE_FILE_MODE)
  } catch (error) {
    await server.stop(true)
    throw error
  }
  return {
    beginDrain: () => {
      draining = true
      for (const ws of [...relays]) {
        ws.close(NORMAL_CLOSE_CODE, "engine stopping")
      }
    },
    close: () => server.stop(true),
  }
}

export type { EngineListener, EngineListenerOptions }
export { attachMod, startEngineListener }

/** Harness of the engine listener's suites: a listener on a socket in a scratch directory, and its clients. */

import { join } from "node:path"
import { noop } from "@makina/core/noop.ts"
import { AUTHORIZATION_HEADER, BEARER_SCHEME, ENGINE_ORIGIN } from "../src/bridgeProtocol.ts"
import type { ClaudeServerLifecycle, LineWriter } from "../src/contract.ts"
import type { EngineEndpoint } from "../src/engineEndpoint.ts"
import { type EngineListener, startEngineListener } from "../src/engineListener.ts"
import { openEngineStream } from "../src/engineStream.ts"
import type { FramedLine } from "../src/mcpMessages.ts"
import { BRIDGE_TEST_TOKEN } from "./claudeMcpHarness.ts"

/** What a listener serves. */
type Engine = Pick<ClaudeServerLifecycle, "serve" | "bridgeCall" | "subscribe">

/** One request's credential, method and body; no token sends no credential. */
interface RequestOptions {
  readonly token?: string
  readonly method?: string
  readonly body?: string
}

const listeners: EngineListener[] = []
const streams: WebSocket[] = []

/** Closes every client stream and listener a test opened. */
async function closeListeners(): Promise<void> {
  for (const stream of streams.splice(0)) {
    stream.close()
  }
  await Promise.all(listeners.splice(0).map((listener) => listener.close()))
}

/**
 * A listener in `directory` over `engine`. A part the test leaves out does nothing: its connection
 * is served to no line and ends, each bridge call is recorded in `calls` and accepted, and a
 * subscription is pushed nothing.
 */
async function listening(
  directory: string,
  engine: Partial<Engine> = {},
  token: string = BRIDGE_TEST_TOKEN,
) {
  const endpoint: EngineEndpoint = {
    directory,
    socket: join(directory, "s"),
    credential: join(directory, "key"),
  }
  const relays: number[] = []
  const calls: { readonly name: string; readonly body: unknown }[] = []
  const listener = await startEngineListener({
    endpoint,
    token,
    engine: {
      serve: engine.serve ?? (() => Promise.resolve()),
      bridgeCall:
        engine.bridgeCall ??
        ((name, body) => {
          calls.push({ name, body })
          return Promise.resolve({ ok: true, changed: true })
        }),
      subscribe: engine.subscribe ?? (() => noop),
    },
    onRelays: (count) => {
      relays.push(count)
    },
  })
  listeners.push(listener)
  return { endpoint, listener, relays, calls }
}

/** One request to the listener at `socket`, a POST unless said otherwise. */
function request(socket: string, path: string, options: RequestOptions = {}): Promise<Response> {
  const headers: Record<string, string> = { "content-type": "application/json" }
  if (options.token !== undefined) {
    headers[AUTHORIZATION_HEADER] = `${BEARER_SCHEME} ${options.token}`
  }
  return fetch(`${ENGINE_ORIGIN}${path}`, {
    unix: socket,
    method: options.method ?? "POST",
    headers,
    body: options.body,
  })
}

/** A client stream on `path`, with each message it is sent and each close code recorded. */
async function clientStream(socket: string, path: string, token: string = BRIDGE_TEST_TOKEN) {
  const messages: string[] = []
  const closes: number[] = []
  const stream = await openEngineStream({
    socket,
    path,
    token,
    onMessage: (text) => {
      messages.push(text)
    },
  })
  stream.addEventListener("close", (event) => {
    closes.push(event.code)
  })
  streams.push(stream)
  return { stream, messages, closes }
}

/**
 * An MCP loop that answers each line in upper case and records what it was given: each line, and
 * whether its connection's signal had aborted when its input ended.
 */
function echoingServe() {
  const lines: string[] = []
  const ended: boolean[] = []
  const serve: Engine["serve"] = async (
    input: AsyncIterable<FramedLine>,
    output: LineWriter,
    signal: AbortSignal,
  ) => {
    for await (const line of input) {
      if (line.kind === "line") {
        lines.push(line.text)
        output(line.text.toUpperCase(), () => undefined)
      }
    }
    ended.push(signal.aborted)
  }
  return { serve, lines, ended }
}

export type { Engine }
export { clientStream, closeListeners, echoingServe, listening, request }

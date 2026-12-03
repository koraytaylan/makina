/**
 * The engine server a mod under test reaches, faked in memory: host_hello over MCP says where it
 * listens, every bridge call is a request over that socket which `answer` answers, and the attach
 * process is a stream the test writes to. Nothing here opens a socket or starts a process.
 */

import {
  ATTACHED_LINE,
  AUTHORIZATION_HEADER,
  BEARER_SCHEME,
  BRIDGE_CALL_PATH,
  BRIDGE_HELLO_TOOL,
  ENGINE_ORIGIN,
  type HostRequest,
} from "../src/bridgeProtocol.ts"
import { createCallAdmission } from "../src/callAdmission.ts"
import type { ModHttpResponse, ModProcessChunk, ModProcessResult } from "../src/modServiceTypes.js"
import { type BridgeContext, bridgeCall } from "../src/toolRouter.ts"

type Json = Record<string, unknown>

/**
 * Where the fake engine server listens and keeps its credential: what its host_hello answers. It lies
 * outside `/state/`, the role state root of the role fixtures, whose file reads are scripted apart.
 */
const ENGINE_TEST_ENDPOINT = {
  socket: "/xdg/makina/engine/4242-4343-abcdef/s",
  credential: "/xdg/makina/engine/4242-4343-abcdef/key",
} as const

/** The HTTP status of an answered bridge call. */
const HTTP_OK = 200

/** One bridge call as the fake server received it. */
interface EngineCall {
  /** The call's name: the last part of the request's path. */
  readonly name: string
  readonly body: Json
  /** The bearer credential the request carried, or the empty string. */
  readonly token: string
  readonly socket: string
  readonly timeoutMs: number
}

/** An answer with a status of its own, for a test of a refused credential. */
interface StatusAnswer {
  readonly httpStatus: number
  readonly body: unknown
}

/** One fake attach process: what it was started with, and the test's hold on its output and its end. */
interface FakeAttach {
  readonly argv: readonly string[]
  readonly input: string | undefined
  /** Whether the mod left the stream, which in Claude Code ends the process. */
  readonly left: () => boolean
  /** Writes text to the process's standard output, as it came and not by line. */
  readonly write: (text: string) => void
  /** Writes one request as the attach process does: one line. */
  readonly push: (request: HostRequest) => void
  /** Ends the process with an exit code. */
  readonly end: (code?: number) => void
}

/** How the fake server behaves beyond its answers. */
interface FakeEngineOptions {
  /** Called with each attach process as the mod starts it, after its attached line unless `silent`. */
  readonly onAttach?: (attach: FakeAttach) => void
  /** Attach processes write no attached line, as one that never connected. */
  readonly silent?: boolean
}

function isStatusAnswer(value: unknown): value is StatusAnswer {
  return typeof value === "object" && value !== null && "httpStatus" in value
}

/** `value` as JSON text; a value JSON cannot carry, as undefined is, gives the empty text. */
function jsonText(value: unknown): string {
  const text: string | undefined = JSON.stringify(value)
  return text ?? ""
}

/** The bearer credential of a request's headers, or the empty string. */
function bearerOf(headers: Readonly<Record<string, string | undefined>>): string {
  const header = headers[AUTHORIZATION_HEADER] ?? ""
  const prefix = `${BEARER_SCHEME} `
  if (!header.startsWith(prefix)) {
    return ""
  }
  return header.slice(prefix.length)
}

type Step = IteratorResult<ModProcessChunk, ModProcessResult>

/** A stream of a fake process's output that a test feeds, and that ends when the mod leaves it. */
function fakeAttach(request: { readonly argv: readonly string[]; readonly input?: string }) {
  const ready: Step[] = []
  let waiting: ((step: Step) => void) | undefined
  let ended: Step | undefined
  let left = false
  const give = (step: Step): void => {
    if (ended !== undefined) {
      return
    }
    if (step.done === true) {
      ended = step
    }
    if (waiting === undefined) {
      ready.push(step)
      return
    }
    const take = waiting
    waiting = undefined
    take(step)
  }
  const stream = {
    next: (): Promise<Step> => {
      const step = ready.shift() ?? ended
      if (step !== undefined) {
        return Promise.resolve(step)
      }
      return new Promise<Step>((resolve) => {
        waiting = resolve
      })
    },
    return: (value: ModProcessResult): Promise<Step> => {
      left = true
      give({ done: true, value })
      return Promise.resolve({ done: true, value })
    },
    throw: (error: unknown): Promise<Step> => Promise.reject(error),
    [Symbol.asyncIterator]: () => stream,
  }
  const attach: FakeAttach = {
    argv: request.argv,
    input: request.input,
    left: () => left,
    write: (text) => give({ done: false, value: { stream: "stdout", text } }),
    push: (pushed) => attach.write(`${JSON.stringify(pushed)}\n`),
    end: (code = 0) => give({ done: true, value: { code, signal: null } }),
  }
  return {
    attach,
    stream: stream as unknown as AsyncGenerator<ModProcessChunk, ModProcessResult>,
  }
}

/** An MCP text result whose payload is the JSON of `value`, as a tool answer carries it. */
function helloResult(value: Json): Json {
  return { content: [{ type: "text", text: JSON.stringify(value) }], isError: false }
}

/**
 * A fake engine server whose bridge calls `answer` answers: its return is the call's JSON body, a
 * {@link StatusAnswer} is a body under another status, and a throw is a request that never reached
 * the server. The services are those of a mod's `$` that reach the engine.
 */
function fakeEngine(answer: (call: EngineCall) => unknown, options: FakeEngineOptions = {}) {
  const calls: EngineCall[] = []
  const attaches: FakeAttach[] = []
  const hellos = { count: 0 }
  const prefix = `${ENGINE_ORIGIN}${BRIDGE_CALL_PATH}`
  const services = {
    mcp: {
      connect: (server: string) => Promise.resolve({ isConnected: true as const, server }),
      call: (_server: string, tool: string, _args: Json): Promise<unknown> => {
        if (tool !== BRIDGE_HELLO_TOOL) {
          return Promise.reject(new Error(`the mod called the MCP tool ${tool}`))
        }
        hellos.count += 1
        return Promise.resolve(helloResult({ ok: true, ...ENGINE_TEST_ENDPOINT }))
      },
    },
    http: {
      fetch: async (
        url: string,
        init: {
          readonly headers: Readonly<Record<string, string>>
          readonly body: string
          readonly socketPath: string
          readonly timeoutMs: number
        },
      ): Promise<ModHttpResponse> => {
        if (!url.startsWith(prefix)) {
          throw new Error(`the mod requested ${url}`)
        }
        const call: EngineCall = {
          name: url.slice(prefix.length),
          body: JSON.parse(init.body) as Json,
          token: bearerOf(init.headers),
          socket: init.socketPath,
          timeoutMs: init.timeoutMs,
        }
        calls.push(call)
        const answered = await answer(call)
        if (isStatusAnswer(answered)) {
          return { status: answered.httpStatus, text: jsonText(answered.body) }
        }
        // An answer of undefined is a body that is no JSON, as a server that answered nothing readable.
        return { status: HTTP_OK, text: jsonText(answered) }
      },
    },
    process: {
      spawn: (request: { readonly argv: readonly string[]; readonly input?: string }) => {
        const { attach, stream } = fakeAttach(request)
        attaches.push(attach)
        if (options.silent !== true) {
          attach.write(`${ATTACHED_LINE}\n`)
        }
        options.onAttach?.(attach)
        return stream
      },
    },
  }
  return { services, calls, attaches, hellos }
}

/**
 * A fake engine server over a real bridge context: each call runs as the engine server runs it, and
 * each attach process is subscribed to the context's queue, so what the engine queues is pushed to
 * the mod under test.
 */
function fakeEngineOver(bridge: BridgeContext) {
  const context = { bridge, admission: createCallAdmission() }
  return fakeEngine(({ name, body }) => bridgeCall(context, name as never, body), {
    onAttach: (attach) => {
      bridge.queue.subscribe({
        push: (request) => attach.push(request),
        end: () => attach.end(),
      })
    },
  })
}

export type { EngineCall, FakeAttach, FakeEngineOptions, StatusAnswer }
export { ENGINE_TEST_ENDPOINT, fakeEngine, fakeEngineOver }

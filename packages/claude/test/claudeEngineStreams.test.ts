import { afterEach, expect, test } from "bun:test"
import { readFile } from "node:fs/promises"
import { join } from "node:path"
import { diagnosticsPath } from "@makina/core/diagnostics.ts"
import { withStateHome } from "@makina/core/test/env.ts"
import { scratchDirectories } from "@makina/core/test/execution.ts"
import { pollUntil } from "@makina/core/test/timing.ts"
import {
  ATTACH_SUPERSEDED_CODE,
  ENGINE_ATTACH_PATH,
  ENGINE_MCP_PATH,
  type HostRequest,
} from "../src/bridgeProtocol.ts"
import { openEngineStream } from "../src/engineStream.ts"
import { closeQueues, newQueue, okOrThrow } from "./claudeBridgeQueueHarness.ts"
import {
  clientStream,
  closeListeners,
  echoingServe,
  listening,
} from "./claudeEngineListenerHarness.ts"
import { BRIDGE_TEST_TOKEN, POLL_ATTEMPTS, POLL_INTERVAL_MS } from "./claudeMcpHarness.ts"

const scratch = scratchDirectories("es-")

afterEach(async () => {
  await closeListeners()
  await closeQueues()
})

/** The code of a stream the server closed in the ordinary way. */
const NORMAL_CLOSE_CODE = 1000
/** A bound on a stream's open that a test of a silent socket waits out. */
const SHORT_OPEN_MS = 50

/** Whether `condition` came true within the suites' bounded wait. */
function until(condition: () => boolean): Promise<boolean> {
  return pollUntil(condition, { attempts: POLL_ATTEMPTS, intervalMs: POLL_INTERVAL_MS })
}

/** A notice request's payload. */
function notice(text: string) {
  return { kind: "notice" as const, text }
}

/** The requests a client stream was sent, parsed. */
function requestsOf(messages: readonly string[]): HostRequest[] {
  return messages.map((message) => JSON.parse(message) as HostRequest)
}

test("the queue's backlog is pushed the moment the stream is accepted, then each request as it is queued, one message each", async () => {
  const queue = newQueue()
  const first = okOrThrow(queue.enqueue(notice("before the attach")), "enqueue")
  const { endpoint } = await listening(await scratch(), { subscribe: queue.subscribe })
  const client = await clientStream(endpoint.socket, ENGINE_ATTACH_PATH)
  expect(await until(() => client.messages.length > 0)).toBe(true)
  const second = okOrThrow(queue.enqueue(notice("after the attach")), "enqueue")
  expect(await until(() => client.messages.length > 1)).toBe(true)
  expect(requestsOf(client.messages)).toEqual([
    { id: first.id, payload: notice("before the attach") },
    { id: second.id, payload: notice("after the attach") },
  ])
  expect(client.closes).toEqual([])
})

test("a newer attach closes the older stream as superseded and takes what is still unanswered; the queue's close ends it in the ordinary way", async () => {
  const queue = newQueue()
  const { endpoint } = await listening(await scratch(), { subscribe: queue.subscribe })
  const older = await clientStream(endpoint.socket, ENGINE_ATTACH_PATH)
  const queued = okOrThrow(queue.enqueue(notice("unanswered")), "enqueue")
  expect(await until(() => older.messages.length > 0)).toBe(true)
  const newer = await clientStream(endpoint.socket, ENGINE_ATTACH_PATH)
  expect(await until(() => older.closes.length > 0 && newer.messages.length > 0)).toBe(true)
  expect(older.closes).toEqual([ATTACH_SUPERSEDED_CODE])
  expect(requestsOf(newer.messages).map((request) => request.id)).toEqual([queued.id])
  expect(newer.closes).toEqual([])
  await queue.close()
  expect(await until(() => newer.closes.length > 0)).toBe(true)
  expect(newer.closes).toEqual([NORMAL_CLOSE_CODE])
})

test("a client that closes its attach stream is detached from the queue", async () => {
  const detached: string[] = []
  const { endpoint } = await listening(await scratch(), {
    subscribe: () => () => {
      detached.push("detached")
    },
  })
  const client = await clientStream(endpoint.socket, ENGINE_ATTACH_PATH)
  expect(detached).toEqual([])
  client.stream.close()
  expect(await until(() => detached.length > 0)).toBe(true)
  expect(detached).toEqual(["detached"])
})

test("a relay's bytes are framed into lines for the engine however they are cut, each answer is one message, and the relay count follows its connection", async () => {
  const { serve, lines, ended } = echoingServe()
  const { endpoint, relays } = await listening(await scratch(), { serve })
  const relay = await clientStream(endpoint.socket, ENGINE_MCP_PATH)
  const bytes = new TextEncoder().encode('{"first":1}\n{"second":2}\n')
  const cut = Math.floor(bytes.length / 2)
  relay.stream.send(bytes.slice(0, cut).buffer as ArrayBuffer)
  relay.stream.send("a text message is no MCP traffic\n")
  relay.stream.send(bytes.slice(cut).buffer as ArrayBuffer)
  expect(await until(() => relay.messages.length > 1)).toBe(true)
  expect(lines).toEqual(['{"first":1}', '{"second":2}'])
  expect(relay.messages).toEqual(['{"FIRST":1}', '{"SECOND":2}'])
  expect(relays).toEqual([1])
  relay.stream.close()
  expect(await until(() => ended.length > 0 && relays.length > 1)).toBe(true)
  expect(ended).toEqual([true])
  expect(relays).toEqual([1, 0])
})

test("two relays are served apart, and the count tells the server when the last one has left", async () => {
  const { serve } = echoingServe()
  const { endpoint, relays } = await listening(await scratch(), { serve })
  const first = await clientStream(endpoint.socket, ENGINE_MCP_PATH)
  const second = await clientStream(endpoint.socket, ENGINE_MCP_PATH)
  second.stream.send(new TextEncoder().encode("second\n").buffer as ArrayBuffer)
  expect(await until(() => second.messages.length > 0)).toBe(true)
  expect(first.messages).toEqual([])
  first.stream.close()
  second.stream.close()
  expect(await until(() => relays.at(-1) === 0)).toBe(true)
  expect(relays).toEqual([1, 2, 1, 0])
})

test("an MCP connection that fails is closed and its failure recorded, and the listener serves the next one", async () => {
  await withStateHome("es-", async () => {
    const outcomes = [() => Promise.reject(new Error("the loop broke")), echoingServe().serve]
    const { endpoint } = await listening(await scratch(), {
      serve: (...connection) => (outcomes.shift() ?? echoingServe().serve)(...connection),
    })
    const failed = await clientStream(endpoint.socket, ENGINE_MCP_PATH)
    expect(await until(() => failed.closes.length > 0)).toBe(true)
    expect(await readFile(diagnosticsPath(), "utf8")).toContain(
      "an MCP connection of the engine server failed: the loop broke",
    )
    const next = await clientStream(endpoint.socket, ENGINE_MCP_PATH)
    next.stream.send(new TextEncoder().encode("still served\n").buffer as ArrayBuffer)
    expect(await until(() => next.messages.length > 0)).toBe(true)
    expect(next.messages).toEqual(["STILL SERVED"])
  })
})

test("a stream with a wrong credential is refused by the server's name, and the engine sees no part of it", async () => {
  const reached: string[] = []
  const { endpoint, relays } = await listening(await scratch(), {
    subscribe: () => {
      reached.push("subscribe")
      return () => undefined
    },
  })
  const refusal = `refused: the engine server at ${endpoint.socket} did not accept the connection`
  await expect(clientStream(endpoint.socket, ENGINE_ATTACH_PATH, "wrong-token")).rejects.toThrow(
    refusal,
  )
  await expect(clientStream(endpoint.socket, ENGINE_MCP_PATH, "wrong-token")).rejects.toThrow(
    refusal,
  )
  expect({ reached, relays }).toEqual({ reached: [], relays: [] })
})

test("a stream to a socket nobody listens on is refused, and so is one whose server never answers in time", async () => {
  const directory = await scratch()
  const absent = join(directory, "s")
  const target = { path: ENGINE_MCP_PATH, token: "any", onMessage: () => undefined }
  await expect(openEngineStream({ ...target, socket: absent })).rejects.toThrow(
    `refused: the engine server at ${absent} did not accept the connection`,
  )
  const silent = Bun.listen({ unix: join(directory, "quiet"), socket: { data: () => undefined } })
  try {
    await expect(
      openEngineStream({ ...target, socket: join(directory, "quiet") }, SHORT_OPEN_MS),
    ).rejects.toThrow(
      `refused: the engine server at ${join(directory, "quiet")} did not answer in time`,
    )
  } finally {
    silent.stop(true)
  }
})

test("closing the listener ends every connection it holds, and reports the relays gone", async () => {
  const queue = newQueue()
  const { serve } = echoingServe()
  const { endpoint, listener, relays } = await listening(await scratch(), {
    serve,
    subscribe: queue.subscribe,
  })
  const relay = await clientStream(endpoint.socket, ENGINE_MCP_PATH)
  const attached = await clientStream(endpoint.socket, ENGINE_ATTACH_PATH)
  await listener.close()
  expect(await until(() => relay.closes.length > 0 && attached.closes.length > 0)).toBe(true)
  expect(relays).toEqual([1, 0])
  await expect(clientStream(endpoint.socket, ENGINE_MCP_PATH)).rejects.toThrow(
    "did not accept the connection",
  )
})

test("openEngineStream delivers onClose even when the server closes right after open", async () => {
  const { endpoint, listener } = await listening(await scratch(), {
    subscribe: () => () => undefined,
  })
  const codes: number[] = []
  await openEngineStream({
    socket: endpoint.socket,
    path: ENGINE_ATTACH_PATH,
    token: BRIDGE_TEST_TOKEN,
    onMessage: () => undefined,
    onClose: (code) => codes.push(code),
  })
  await listener.close()
  expect(await until(() => codes.length === 1)).toBe(true)
})

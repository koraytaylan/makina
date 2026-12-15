import { afterEach, expect, test } from "bun:test"
import { stat } from "node:fs/promises"
import { CONFIG_COMMAND_NAME } from "@makina/core/commandText.ts"
import { PERMISSION_MODULUS, PRIVATE_FILE_MODE } from "@makina/core/fsPath.ts"
import { noop } from "@makina/core/noop.ts"
import { forEachSequentially } from "@makina/core/sequential.ts"
import { scratchDirectories } from "@makina/core/test/execution.ts"
import {
  BRIDGE_CALL_NAMES,
  BRIDGE_CALL_PATH,
  BRIDGE_COMMAND_CALL,
  BRIDGE_FACTS_CALL,
  BRIDGE_REPLY_CALL,
  BRIDGE_ROLE_EVENT_CALL,
  type BridgeCallResult,
  bridgeRefusal,
  ENGINE_ATTACH_PATH,
  ENGINE_MCP_PATH,
  MAX_BRIDGE_BODY_BYTES,
} from "../src/bridgeProtocol.ts"
import { createBridgeQueue } from "../src/bridgeQueue.ts"
import { attachMod } from "../src/engineListener.ts"
import { createMainSessionFacts, UNAUTHORIZED_MESSAGE } from "../src/roleRegistry.ts"
import { configFile, engineBridge, engineFor, repository } from "./claudeBridgeHarness.ts"
import { closeQueues, okOrThrow } from "./claudeBridgeQueueHarness.ts"
import { clientStream, closeListeners, listening, request } from "./claudeEngineListenerHarness.ts"
import { BRIDGE_TEST_TOKEN } from "./claudeMcpHarness.ts"

const scratch = scratchDirectories("el-")

afterEach(async () => {
  await closeListeners()
  await closeQueues()
})

const STATUS = {
  ok: 200,
  unauthorized: 401,
  notFound: 404,
  methodNotAllowed: 405,
  tooLarge: 413,
  serviceUnavailable: 503,
}
const UNAUTHORIZED = bridgeRefusal("unauthorized", UNAUTHORIZED_MESSAGE)
const AUTHORIZED = { token: BRIDGE_TEST_TOKEN }
/** The path of one bridge call. */
const callPath = (name: string) => `${BRIDGE_CALL_PATH}${name}`

test("the socket is private to the user", async () => {
  const { endpoint } = await listening(await scratch())
  expect((await stat(endpoint.socket)).mode % PERMISSION_MODULUS).toBe(PRIVATE_FILE_MODE)
})

test("a request with no credential or a wrong one is answered 401 on every path, before the engine sees any of it", async () => {
  const reached: string[] = []
  const { endpoint, calls, relays } = await listening(await scratch(), {
    serve: () => {
      reached.push("serve")
      return Promise.resolve()
    },
    subscribe: () => {
      reached.push("subscribe")
      return noop
    },
  })
  const paths = [callPath(BRIDGE_COMMAND_CALL), ENGINE_MCP_PATH, ENGINE_ATTACH_PATH, "/elsewhere"]
  const credentials = [undefined, "wrong-token", `${BRIDGE_TEST_TOKEN}x`, `x ${BRIDGE_TEST_TOKEN}`]
  const attempts = paths.flatMap((path) => credentials.map((token) => ({ path, token })))
  await forEachSequentially(attempts, async ({ path, token }) => {
    const response = await request(endpoint.socket, path, { token, body: "{}" })
    expect(response.status).toBe(STATUS.unauthorized)
    expect(await response.json()).toEqual(UNAUTHORIZED)
  })
  expect({ calls, relays, reached }).toEqual({ calls: [], relays: [], reached: [] })
})

test("a refused credential leaves everything as it was: no reply is taken, no facts are stored and no command runs", async () => {
  const root = await repository(scratch)
  const bridge = engineBridge(root)
  const call = engineFor(bridge)
  const { endpoint } = await listening(await scratch(), {
    bridgeCall: (name, body) =>
      call(name, body as Record<string, unknown>) as Promise<BridgeCallResult>,
  })
  const queued = okOrThrow(createBridgeQueue().enqueue({ kind: "notice", text: "kept" }), "enqueue")
  const reply = JSON.stringify({ id: queued.id, payload: null })
  const refused = [
    { name: BRIDGE_REPLY_CALL, body: reply },
    { name: BRIDGE_FACTS_CALL, body: JSON.stringify({ model: "claude-test", effort: "high" }) },
    {
      name: BRIDGE_COMMAND_CALL,
      body: JSON.stringify({ name: CONFIG_COMMAND_NAME, args: "concurrency 5" }),
    },
  ]
  await forEachSequentially(refused, async ({ name, body }) => {
    const response = await request(endpoint.socket, callPath(name), {
      token: "not-the-token",
      body,
    })
    expect(response.status).toBe(STATUS.unauthorized)
  })
  expect(bridge.facts.current()).toEqual(createMainSessionFacts().current())
  expect(await configFile(root)).toBeUndefined()
  const taken = await request(endpoint.socket, callPath(BRIDGE_REPLY_CALL), {
    ...AUTHORIZED,
    body: reply,
  })
  expect(await taken.json()).toEqual({ ok: true, id: queued.id, status: "acked" })
})

test("each bridge call is answered 200 with what the engine answers, its body handed on as parsed JSON", async () => {
  const { endpoint, calls } = await listening(await scratch())
  await forEachSequentially(BRIDGE_CALL_NAMES, async (name) => {
    const response = await request(endpoint.socket, callPath(name), {
      ...AUTHORIZED,
      body: JSON.stringify({ sent: name }),
    })
    expect(response.status).toBe(STATUS.ok)
    expect(await response.json()).toEqual({ ok: true, changed: true })
  })
  expect(calls).toEqual(BRIDGE_CALL_NAMES.map((name) => ({ name, body: { sent: name } })))
})

test("a body that is no JSON reaches its call as no arguments at all, which the call refuses", async () => {
  const bridge = engineBridge(await repository(scratch))
  const call = engineFor(bridge)
  const { endpoint } = await listening(await scratch(), {
    bridgeCall: (name, body) =>
      call(name, body as Record<string, unknown>) as Promise<BridgeCallResult>,
  })
  const response = await request(endpoint.socket, callPath(BRIDGE_FACTS_CALL), {
    ...AUTHORIZED,
    body: "model=claude",
  })
  expect(response.status).toBe(STATUS.ok)
  expect(await response.json()).toMatchObject({ ok: false, reason: "invalid-arguments" })
  expect(bridge.facts.current()).toEqual(createMainSessionFacts().current())
})

test("an unknown call, another method and an unknown path are refused by status and in the bridge shape, and none reaches the engine", async () => {
  const { endpoint, calls } = await listening(await scratch())
  const cases = [
    { path: callPath("host_poll"), status: STATUS.notFound, said: "no such call" },
    { path: callPath(""), status: STATUS.notFound, said: "no such call" },
    {
      path: callPath(BRIDGE_REPLY_CALL),
      method: "GET",
      status: STATUS.methodNotAllowed,
      said: `${BRIDGE_REPLY_CALL} takes a POST`,
    },
    { path: "/elsewhere", status: STATUS.notFound, said: "no such path" },
    {
      path: ENGINE_ATTACH_PATH,
      status: STATUS.notFound,
      said: `${ENGINE_ATTACH_PATH} takes a stream`,
    },
  ]
  await forEachSequentially(cases, async ({ path, method, status, said }) => {
    const response = await request(endpoint.socket, path, { ...AUTHORIZED, method })
    expect(response.status).toBe(status)
    const answer = (await response.json()) as { reason: string; message: string }
    expect(answer.reason).toBe("invalid-arguments")
    expect(answer.message).toStartWith("refused: ")
    expect(answer.message).toContain(said)
  })
  expect(calls).toEqual([])
})

test("a body past the bound is refused before the engine sees it, and one at the bound is taken", async () => {
  const { endpoint, calls } = await listening(await scratch())
  const envelope = JSON.stringify({ args: "" }).length
  const atBound = JSON.stringify({ args: "x".repeat(MAX_BRIDGE_BODY_BYTES - envelope) })
  const taken = await request(endpoint.socket, callPath(BRIDGE_COMMAND_CALL), {
    ...AUTHORIZED,
    body: atBound,
  })
  expect(taken.status).toBe(STATUS.ok)
  const refused = await request(endpoint.socket, callPath(BRIDGE_COMMAND_CALL), {
    ...AUTHORIZED,
    body: `${atBound} `,
  })
  expect(refused.status).toBe(STATUS.tooLarge)
  expect(calls).toHaveLength(1)
})

test("beginDrain rejects new /mcp and host_command with 503, closes MCP relays, and keeps attach/replies open", async () => {
  const { endpoint, listener } = await listening(await scratch())
  const mcpRelay = await clientStream(endpoint.socket, ENGINE_MCP_PATH)
  const attach = await clientStream(endpoint.socket, ENGINE_ATTACH_PATH)
  listener.beginDrain()
  await Bun.sleep(0)
  expect(mcpRelay.closes.length).toBeGreaterThan(0)
  expect(attach.closes).toEqual([])
  const newMcp = await request(endpoint.socket, ENGINE_MCP_PATH, { ...AUTHORIZED, method: "GET" })
  expect(newMcp.status).toBe(STATUS.serviceUnavailable)
  const cmd = await request(endpoint.socket, callPath(BRIDGE_COMMAND_CALL), {
    ...AUTHORIZED,
    body: JSON.stringify({ name: CONFIG_COMMAND_NAME, args: "" }),
  })
  expect(cmd.status).toBe(STATUS.serviceUnavailable)
  const reply = await request(endpoint.socket, callPath(BRIDGE_REPLY_CALL), {
    ...AUTHORIZED,
    body: JSON.stringify({ id: "1", payload: {} }),
  })
  expect(reply.status).toBe(STATUS.ok)
  const roleEvent = await request(endpoint.socket, callPath(BRIDGE_ROLE_EVENT_CALL), {
    ...AUTHORIZED,
    body: JSON.stringify({ event: "step" }),
  })
  expect(roleEvent.status).toBe(STATUS.ok)
})

test("attachMod closes the websocket and unsubscribes when send returns SEND_DROPPED", () => {
  const closed: number[] = []
  let unsubscribed = false
  let pushed: ((request: unknown) => void) | undefined
  const fakeWs = {
    data: { path: ENGINE_ATTACH_PATH, release: undefined as (() => void) | undefined },
    send: () => 0,
    close: () => {
      closed.push(1)
    },
  }
  const fakeEngine = {
    subscribe: (sub: { push: (request: unknown) => void }) => {
      pushed = sub.push
      return () => {
        unsubscribed = true
      }
    },
  }
  attachMod(fakeWs as never, fakeEngine as never)
  pushed?.({ id: "req-1", payload: { kind: "notice", text: "hi" } })
  expect(closed).toEqual([1])
  fakeWs.data.release?.()
  expect(unsubscribed).toBe(true)
})

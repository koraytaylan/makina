import { beforeEach, expect, test } from "bun:test"
import { CONFIG_COMMAND_NAME } from "@makina/core/commandText.ts"
import { registryKey } from "@makina/core/hostRegistry.ts"
import {
  BRIDGE_COMMAND_CALL,
  BRIDGE_FACTS_CALL,
  ENGINE_CALL_TIMEOUT_MS,
  ENGINE_COMMAND_TIMEOUT_MS,
  MAX_BRIDGE_TOKEN_LENGTH,
} from "../src/bridgeProtocol.ts"
import {
  callEngine,
  ENGINE_ADDRESS_REGISTRY_NAME,
  engineAccess,
  forgetEngineAddress,
  runCommandInEngine,
} from "../src/modSupport.ts"
import type { ModHookContext } from "../src/modTypes.js"
import { UNAUTHORIZED_MESSAGE } from "../src/roleRegistry.ts"
import { ENGINE_TEST_ENDPOINT, type EngineCall, fakeEngine } from "./claudeFakeEngine.ts"
import { toolResult } from "./claudeMcpHarness.ts"

/** Where the engine server that took the first one's place listens. */
const RESTARTED_ENDPOINT = {
  socket: "/xdg/makina/engine/4242-5555-abcdef/s",
  credential: "/xdg/makina/engine/4242-5555-abcdef/key",
} as const

/** The status of a request whose credential the engine server refused. */
const UNAUTHORIZED_STATUS = 401

const FACTS = { model: "claude-test", effort: "high" }

/**
 * A mod context whose host_hello answers `server.endpoint`, whose files are `files`, and whose bridge
 * calls `answer` answers; `hellos` keeps the socket of each host_hello answer and `reads` each file read.
 */
function accessContext(
  files: Map<string, string>,
  answer: (call: EngineCall) => unknown = () => ({ ok: true, changed: true }),
) {
  const server: { endpoint: unknown } = { endpoint: ENGINE_TEST_ENDPOINT }
  const hellos: unknown[] = []
  const reads: string[] = []
  const engine = fakeEngine(answer)
  const $ = {
    plugin: { name: "makina", root: "/plugin/root" },
    ...engine.services,
    mcp: {
      connect: engine.services.mcp.connect,
      call: () => {
        hellos.push(server.endpoint)
        return Promise.resolve(toolResult({ ok: true, ...(server.endpoint as object) }))
      },
    },
    fs: {
      read: (path: string) => {
        reads.push(path)
        const text = files.get(path)
        if (text === undefined) {
          return Promise.reject(new Error(`ENOENT: ${path}`))
        }
        return Promise.resolve(text)
      },
    },
  } as unknown as ModHookContext
  return { $, server, hellos, reads, calls: engine.calls }
}

beforeEach(() => {
  const host = globalThis as unknown as Record<symbol, unknown>
  delete host[registryKey(ENGINE_ADDRESS_REGISTRY_NAME)]
})

test("the mod asks host_hello once, reads the credential file it names for every call, and sends it as the bearer over the socket", async () => {
  const files = new Map([[ENGINE_TEST_ENDPOINT.credential, "token-one\n"]])
  const { $, hellos, reads, calls } = accessContext(files)
  expect(await engineAccess($)).toEqual({ socket: ENGINE_TEST_ENDPOINT.socket, token: "token-one" })
  expect(await callEngine($, BRIDGE_FACTS_CALL, FACTS)).toEqual({ ok: true, changed: true })
  expect(hellos).toEqual([ENGINE_TEST_ENDPOINT])
  expect(reads).toEqual([ENGINE_TEST_ENDPOINT.credential, ENGINE_TEST_ENDPOINT.credential])
  expect(calls).toEqual([
    {
      name: BRIDGE_FACTS_CALL,
      body: FACTS,
      token: "token-one",
      socket: ENGINE_TEST_ENDPOINT.socket,
      timeoutMs: ENGINE_CALL_TIMEOUT_MS,
    },
  ])
})

test("a command waits for its answer under the command bound, far past a call's own", async () => {
  const files = new Map([[ENGINE_TEST_ENDPOINT.credential, "token-one\n"]])
  const { $, calls } = accessContext(files, () => ({ ok: true, text: "done" }))
  expect(await runCommandInEngine($, CONFIG_COMMAND_NAME, "")).toEqual({ ok: true, text: "done" })
  expect(calls.map((call) => [call.name, call.timeoutMs])).toEqual([
    [BRIDGE_COMMAND_CALL, ENGINE_COMMAND_TIMEOUT_MS],
  ])
  expect(ENGINE_COMMAND_TIMEOUT_MS).toBeGreaterThan(ENGINE_CALL_TIMEOUT_MS)
})

test("a cached endpoint whose credential file is gone is learned again from the server that took its place", async () => {
  const files = new Map<string, string>([[ENGINE_TEST_ENDPOINT.credential, "token-one\n"]])
  const { $, server, hellos } = accessContext(files)
  expect((await engineAccess($)).token).toBe("token-one")
  files.clear()
  files.set(RESTARTED_ENDPOINT.credential, "token-two\n")
  server.endpoint = RESTARTED_ENDPOINT
  expect(await engineAccess($)).toEqual({ socket: RESTARTED_ENDPOINT.socket, token: "token-two" })
  expect(hellos).toEqual([ENGINE_TEST_ENDPOINT, RESTARTED_ENDPOINT])
})

test("a refused credential drops the cached endpoint, so the next call asks host_hello again", async () => {
  const files = new Map([
    [ENGINE_TEST_ENDPOINT.credential, "token-one\n"],
    [RESTARTED_ENDPOINT.credential, "token-two\n"],
  ])
  const refusal = { ok: false, reason: "unauthorized", message: UNAUTHORIZED_MESSAGE }
  const { $, server, hellos } = accessContext(files, () => ({
    httpStatus: UNAUTHORIZED_STATUS,
    body: refusal,
  }))
  expect(await callEngine($, BRIDGE_FACTS_CALL, FACTS)).toEqual(refusal)
  server.endpoint = RESTARTED_ENDPOINT
  expect((await engineAccess($)).token).toBe("token-two")
  expect(hellos).toEqual([ENGINE_TEST_ENDPOINT, RESTARTED_ENDPOINT])
})

test("a request that never reached the server is thrown and drops the cached endpoint", async () => {
  const files = new Map([[ENGINE_TEST_ENDPOINT.credential, "token-one\n"]])
  const { $, hellos } = accessContext(files, () => {
    throw new Error("connect ENOENT")
  })
  await expect(callEngine($, BRIDGE_FACTS_CALL, FACTS)).rejects.toThrow("connect ENOENT")
  await expect(callEngine($, BRIDGE_FACTS_CALL, FACTS)).rejects.toThrow("connect ENOENT")
  expect(hellos).toEqual([ENGINE_TEST_ENDPOINT, ENGINE_TEST_ENDPOINT])
})

test("an answer that is not JSON is refused and never handed on", async () => {
  const files = new Map([[ENGINE_TEST_ENDPOINT.credential, "token-one\n"]])
  const { $ } = accessContext(files, () => undefined)
  await expect(callEngine($, BRIDGE_FACTS_CALL, FACTS)).rejects.toThrow(
    "an answer that is not JSON",
  )
})

test("a host_hello answer that is not two absolute paths is refused before any file is read or request sent", async () => {
  const { $, server, reads, calls } = accessContext(new Map())
  server.endpoint = { socket: "../../etc/passwd", credential: "/xdg/makina/engine/key" }
  await expect(engineAccess($)).rejects.toThrow("a result in an unexpected shape")
  expect(reads).toEqual([])
  expect(calls).toEqual([])
})

test("an empty or over-long credential file is refused before anything is sent with it", async () => {
  const empty = accessContext(new Map([[ENGINE_TEST_ENDPOINT.credential, " \n"]]))
  await expect(callEngine(empty.$, BRIDGE_FACTS_CALL, FACTS)).rejects.toThrow(
    "refused: the Makina engine connection key file is empty",
  )
  const long = accessContext(
    new Map([[ENGINE_TEST_ENDPOINT.credential, "x".repeat(MAX_BRIDGE_TOKEN_LENGTH + 1)]]),
  )
  await expect(callEngine(long.$, BRIDGE_FACTS_CALL, FACTS)).rejects.toThrow(
    `refused: the Makina engine connection key file is longer than ${MAX_BRIDGE_TOKEN_LENGTH} characters`,
  )
  expect([...empty.calls, ...long.calls]).toEqual([])
})

test("the mod connects its engine's server before host_hello, and a server that cannot connect is refused with its reason", async () => {
  const { $, hellos } = accessContext(new Map())
  const connects: string[] = []
  $.mcp.connect = (server) => {
    connects.push(server)
    return Promise.resolve({ isConnected: false, reason: "failed", message: "the server exited" })
  }
  await expect(engineAccess($)).rejects.toThrow("did not connect: the server exited")
  expect(connects).toEqual(["makina"])
  expect(hellos).toEqual([])
})

test("forgetEngineAddress bumps epoch so an in-flight host_hello does not write back a stale endpoint", async () => {
  const files = new Map([
    [ENGINE_TEST_ENDPOINT.credential, "token-one\n"],
    [RESTARTED_ENDPOINT.credential, "token-two\n"],
  ])
  const { $, server } = accessContext(files)
  let releaseHello!: () => void
  const baseCall = $.mcp.call
  let callIndex = 0
  $.mcp.call = async (target, tool, input) => {
    callIndex += 1
    const result = await baseCall(target, tool, input)
    if (callIndex === 1) {
      await new Promise<void>((done) => {
        releaseHello = done
      })
    }
    return result
  }
  const stale = engineAccess($)
  await Bun.sleep(0)
  forgetEngineAddress()
  server.endpoint = RESTARTED_ENDPOINT
  expect((await engineAccess($)).token).toBe("token-two")
  releaseHello()
  expect((await stale).token).toBe("token-one")
  // The superseded epoch-0 lookup must not overwrite the epoch-1 cached endpoint.
  expect((await engineAccess($)).socket).toBe(RESTARTED_ENDPOINT.socket)
})

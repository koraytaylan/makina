import { beforeEach, expect, test } from "bun:test"
import {
  BRIDGE_HELLO_TOOL,
  BRIDGE_STATUS_TOOL,
  bridgeTokenRelativePath,
} from "../src/claude/bridgeProtocol.ts"
import { callBridgeTool, readBridgeToken } from "../src/claude/modSupport.ts"
import type { ModHookContext } from "../src/claude/modTypes.js"
import { registryKey } from "../src/hostRegistry.ts"
import { BRIDGE_TEST_INSTANCE, connectedServer, toolResult } from "./claudeMcpHarness.ts"

/** The instance a restarted engine answers with. */
const RESTARTED_INSTANCE = "4243-cccccccccccccccccccccccccccccccc"

/** A mod context whose engine answers host_hello with `engine.instance` and whose credential files are `files`. */
function instanceContext(files: Map<string, string>, engine: { instance: string }) {
  const hellos: string[] = []
  const $ = {
    plugin: { name: "makina", root: "/plugin/root" },
    mcp: {
      connect: connectedServer,
      call: (_server: string, tool: string) => {
        if (tool === BRIDGE_HELLO_TOOL) {
          hellos.push(engine.instance)
          return Promise.resolve(toolResult({ ok: true, instance: engine.instance }))
        }
        return Promise.resolve(
          toolResult({ ok: false, reason: "unauthorized", message: "the key is wrong" }),
        )
      },
    },
    fs: {
      read: (path: string) => {
        const text = files.get(path)
        if (text === undefined) {
          return Promise.reject(new Error(`ENOENT: ${path}`))
        }
        return Promise.resolve(text)
      },
    },
  } as unknown as ModHookContext
  return { $, hellos }
}

/** The credential path of `instance` under the fixture plugin root. */
const pathOf = (instance: string) => `/plugin/root/${bridgeTokenRelativePath(instance)}`

beforeEach(() => {
  const host = globalThis as unknown as Record<symbol, unknown>
  delete host[registryKey("claude-bridge-instance")]
})

test("the mod reads the credential file its engine's instance names, and asks host_hello once", async () => {
  const files = new Map([[pathOf(BRIDGE_TEST_INSTANCE), "token-one\n"]])
  const { $, hellos } = instanceContext(files, { instance: BRIDGE_TEST_INSTANCE })
  expect(await readBridgeToken($)).toBe("token-one")
  expect(await readBridgeToken($)).toBe("token-one")
  expect(hellos).toEqual([BRIDGE_TEST_INSTANCE])
})

test("a cached instance whose credential file is gone is learned again from the restarted engine", async () => {
  const files = new Map([[pathOf(BRIDGE_TEST_INSTANCE), "token-one\n"]])
  const engine = { instance: BRIDGE_TEST_INSTANCE }
  const { $, hellos } = instanceContext(files, engine)
  expect(await readBridgeToken($)).toBe("token-one")
  files.clear()
  files.set(pathOf(RESTARTED_INSTANCE), "token-two\n")
  engine.instance = RESTARTED_INSTANCE
  expect(await readBridgeToken($)).toBe("token-two")
  expect(hellos).toEqual([BRIDGE_TEST_INSTANCE, RESTARTED_INSTANCE])
})

test("an unauthorized refusal drops the cached instance, so the next read asks host_hello again", async () => {
  const files = new Map([
    [pathOf(BRIDGE_TEST_INSTANCE), "token-one\n"],
    [pathOf(RESTARTED_INSTANCE), "token-two\n"],
  ])
  const engine = { instance: BRIDGE_TEST_INSTANCE }
  const { $, hellos } = instanceContext(files, engine)
  const token = await readBridgeToken($)
  await callBridgeTool($, BRIDGE_STATUS_TOOL, { token })
  engine.instance = RESTARTED_INSTANCE
  expect(await readBridgeToken($)).toBe("token-two")
  expect(hellos).toEqual([BRIDGE_TEST_INSTANCE, RESTARTED_INSTANCE])
})

test("a host_hello answer that is not an instance is refused before any file is read", async () => {
  const { $ } = instanceContext(new Map(), { instance: "../../etc/passwd" })
  await expect(readBridgeToken($)).rejects.toThrow("a result in an unexpected shape")
})

test("the mod connects its engine's server before host_hello, and a server that cannot connect is refused with its reason", async () => {
  const { $, hellos } = instanceContext(new Map(), { instance: BRIDGE_TEST_INSTANCE })
  const connects: string[] = []
  $.mcp.connect = (server) => {
    connects.push(server)
    return Promise.resolve({ isConnected: false, reason: "failed", message: "the server exited" })
  }
  await expect(readBridgeToken($)).rejects.toThrow("did not connect: the server exited")
  expect(connects).toEqual(["makina"])
  expect(hellos).toEqual([])
})

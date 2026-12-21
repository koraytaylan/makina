import { afterEach, beforeEach, expect, test } from "bun:test"
import { doublingBackoffMs } from "@makina/core/backoff.ts"
import { registryKey } from "@makina/core/hostRegistry.ts"
import { noop } from "@makina/core/noop.ts"
import { encodedByteLength } from "../src/bridgeGuards.ts"
import {
  ATTACH_SUPERSEDED_EXIT,
  BRIDGE_FACTS_CALL,
  BRIDGE_RETRY_BACKOFF_MS,
  HOST_REQUEST_ID_PATTERN,
  type HostRequest,
  MAX_PAYLOAD_BYTES,
} from "../src/bridgeProtocol.ts"
import { ATTACH_ATTEMPTS } from "../src/modAttach.ts"
import { paneHolder } from "../src/modPaneRead.ts"
import { ENGINE_ADDRESS_REGISTRY_NAME } from "../src/modSupport.ts"
import { ENGINE_TEST_ENDPOINT } from "./claudeFakeEngine.ts"
import { BRIDGE_TEST_TOKEN, EFFECT, NOTICE } from "./claudeMcpHarness.ts"
import {
  attachedProcess,
  attachHarness,
  resetAttachState,
  until,
} from "./claudeModAttachHarness.ts"
import { deliveryHarness } from "./claudeModDeliveryHarness.ts"
import { captureHooks } from "./claudeModLoopHarness.ts"

beforeEach(resetAttachState)
afterEach(resetAttachState)

/** The exit code of an attach process that failed to connect. */
const FAILED_EXIT = 1
/** The most characters and digits HOST_REQUEST_ID_PATTERN takes on each side of an id's hyphen. */
const ID_PREFIX_CHARACTERS = 64
const ID_SEQUENCE_DIGITS = 16
/** The longest id a request can carry. */
const LONGEST_ID = `${"a".repeat(ID_PREFIX_CHARACTERS)}-${"9".repeat(ID_SEQUENCE_DIGITS)}`
/** Characters past a payload's bound by which an over-long line exceeds what a request can be. */
const OVER_LONG_BY = 1024

test("the attach process is started with the server's socket as its argument and the credential on its input, never in its arguments", async () => {
  const t = attachHarness()
  const attach = await attachedProcess(t)
  expect(attach.argv).toEqual([
    "bun",
    "/plugin/root/packages/claude/src/attach.ts",
    ENGINE_TEST_ENDPOINT.socket,
  ])
  expect(attach.input).toBe(`${BRIDGE_TEST_TOKEN}\n`)
  expect(attach.argv.join(" ")).not.toContain(BRIDGE_TEST_TOKEN)
})

test("a second call while attached starts no second process", async () => {
  const t = attachHarness()
  await attachedProcess(t)
  t.attach()
  t.attach()
  expect(await until(() => t.attaches.length > 1)).toBe(false)
  expect(t.attachment.running).toBe(true)
})

test("once the stream is up the session's model and effort are posted if they never were, and the run views are drawn", async () => {
  const t = attachHarness({ settings: { effortLevel: "medium" } })
  await attachedProcess(t)
  expect(await until(() => t.h.invalidations() > 0)).toBe(true)
  const facts = t.h.calls.filter((call) => call.tool === BRIDGE_FACTS_CALL)
  expect(facts.map((call) => call.args.effort)).toEqual(["medium"])
})

test("a stream that is not up yet posts nothing and draws nothing", async () => {
  const t = attachHarness({ settings: { effortLevel: "medium" }, attach: { silent: true } })
  await attachedProcess(t)
  expect(await until(() => t.h.calls.length > 0 || t.h.invalidations() > 0)).toBe(false)
})

test("a stream that never comes up is attached ATTACH_ATTEMPTS times with doubling delays, then one transcript line says so and nothing runs on; the next call attaches again", async () => {
  const t = attachHarness({
    attach: { silent: true, onAttach: (attach) => attach.end(FAILED_EXIT) },
  })
  t.attach()
  expect(await until(() => !t.attachment.running)).toBe(true)
  expect(t.attaches).toHaveLength(ATTACH_ATTEMPTS)
  expect(t.delays).toEqual(
    Array.from({ length: ATTACH_ATTEMPTS - 1 }, (_, index) =>
      doublingBackoffMs(BRIDGE_RETRY_BACKOFF_MS, index + 1),
    ),
  )
  const lost =
    "lost the connection to the makina engine: the engine server closed the connection; the next makina command reconnects"
  expect(t.h.logs).toEqual([lost])
  expect(await until(() => t.attaches.length > ATTACH_ATTEMPTS)).toBe(false)
  t.attach()
  expect(await until(() => !t.attachment.running)).toBe(true)
  expect(t.attaches).toHaveLength(ATTACH_ATTEMPTS + ATTACH_ATTEMPTS)
  expect(t.h.logs).toEqual([lost, lost])
})

test("the pane says the engine is lost and how to reconnect, in place of the view it drew last", async () => {
  const t = attachHarness({
    attach: { silent: true, onAttach: (attach) => attach.end(FAILED_EXIT) },
  })
  paneHolder().state = undefined
  t.attach()
  expect(await until(() => !t.attachment.running)).toBe(true)
  expect(paneHolder().state).toBe(
    "makina: lost the connection to the engine (the engine server closed the connection). Run a makina command to reconnect; if that fails, reconnect the makina server with /mcp.",
  )
  expect(t.h.invalidations()).toBeGreaterThan(0)
  paneHolder().state = undefined
})

test("a stream a newer attach took the place of is not attached again, and nothing is said", async () => {
  const t = attachHarness({ attach: { onAttach: (attach) => attach.end(ATTACH_SUPERSEDED_EXIT) } })
  t.attach()
  expect(await until(() => !t.attachment.running)).toBe(true)
  expect(t.attaches).toHaveLength(1)
  expect(t.delays).toEqual([])
  expect(t.h.logs).toEqual([])
})

test("a stream the server closed is attached again after the first delay, and its requests are delivered", async () => {
  const t = attachHarness()
  const first = await attachedProcess(t)
  first.end()
  expect(await until(() => t.attaches.length > 1)).toBe(true)
  expect(t.delays).toEqual([BRIDGE_RETRY_BACKOFF_MS])
  t.attaches[1]?.push(NOTICE)
  expect(await until(() => t.replies().length > 0)).toBe(true)
  expect(t.replies()).toEqual([{ id: NOTICE.id, payload: EFFECT }])
  expect(t.h.logs).toEqual([])
})

test("the session's end leaves the stream, which ends the process, and attaches nothing more", async () => {
  const t = attachHarness()
  const attach = await attachedProcess(t)
  expect(attach.left()).toBe(false)
  t.ending.abort()
  expect(await until(() => !t.attachment.running)).toBe(true)
  expect(attach.left()).toBe(true)
  expect(t.attaches).toHaveLength(1)
  t.attach()
  expect(t.attachment.running).toBe(false)
})

test("a request at its payload bound under the longest id fits one pushed line", async () => {
  const t = attachHarness()
  const attach = await attachedProcess(t)
  const room = MAX_PAYLOAD_BYTES - encodedByteLength({ kind: "notice", text: "" })
  const largest: HostRequest = {
    id: LONGEST_ID,
    payload: { kind: "notice", text: "x".repeat(room) },
  }
  expect(encodedByteLength(largest.payload)).toBe(MAX_PAYLOAD_BYTES)
  expect(HOST_REQUEST_ID_PATTERN.test(LONGEST_ID)).toBe(true)
  expect(HOST_REQUEST_ID_PATTERN.test(`a${LONGEST_ID}`)).toBe(false)
  expect(HOST_REQUEST_ID_PATTERN.test(`${LONGEST_ID}9`)).toBe(false)
  attach.push(largest)
  expect(await until(() => t.replies().length > 0)).toBe(true)
  expect(t.replies()).toEqual([{ id: LONGEST_ID, payload: EFFECT }])
  expect(attach.left()).toBe(false)
})

test("a line longer than any request is refused: the stream is left before the line is whole, nothing is applied, and the mod attaches again", async () => {
  const t = attachHarness()
  const attach = await attachedProcess(t)
  attach.write("x".repeat(MAX_PAYLOAD_BYTES + OVER_LONG_BY))
  expect(await until(() => t.attaches.length > 1)).toBe(true)
  expect(attach.left()).toBe(true)
  expect(t.replies()).toEqual([])
  expect(t.h.toasts).toEqual([])
})

test("a line that is no request ends that stream with nothing applied, and the mod attaches again", async () => {
  const t = attachHarness()
  const attach = await attachedProcess(t)
  attach.write('{"id":7,"payload":null}\n')
  expect(await until(() => t.attaches.length > 1)).toBe(true)
  expect(attach.left()).toBe(true)
  expect(t.replies()).toEqual([])
})

test("an attached stream that closes without supersession forgets the cached engine address before reconnecting", async () => {
  const t = attachHarness()
  const first = await attachedProcess(t)
  const host = globalThis as unknown as Record<symbol, unknown>
  expect(host[registryKey(ENGINE_ADDRESS_REGISTRY_NAME)]).toBeDefined()
  first.end()
  expect(await until(() => t.attaches.length > 1)).toBe(true)
  expect(t.h.engine.hellos.count).toBeGreaterThanOrEqual(2)
})

test("mod reload preserves wasMainChat and re-attaches via turn.start without a second session.start", async () => {
  delete (globalThis as unknown as Record<symbol, unknown>)[registryKey("claudeModMainSession")]
  const firstHooks = captureHooks()
  const harnessA = deliveryHarness({ attach: { silent: false } })
  await firstHooks["session.start"](harnessA.$, { isInteractive: true }, noop)
  expect(await until(() => harnessA.engine.attaches.length === 1)).toBe(true)

  const secondHooks = captureHooks()
  const harnessB = deliveryHarness({ attach: { silent: false } })
  await secondHooks["turn.start"](harnessB.$, { turnId: "t-2" }, noop)
  expect(await until(() => harnessB.engine.attaches.length === 1)).toBe(true)
  await secondHooks["session.end"](harnessB.$, { reason: "exit" }, noop)
})

test("role sessions cache chatRole once and repeated ui.render/turn.start never attach-storm", async () => {
  delete (globalThis as unknown as Record<symbol, unknown>)[registryKey("claudeModMainSession")]
  const roleHooks = captureHooks()
  const roleHarness = deliveryHarness({ attach: { silent: false } })
  let envReads = 0
  const roleEnv = {
    ...roleHarness.$,
    env: {
      get: (name: string) => {
        if (name === "MAKINA_ROLE_RULES") {
          envReads += 1
          return Promise.resolve("/tmp/rules.json")
        }
        return Promise.resolve(undefined)
      },
    },
  }
  await roleHooks["session.start"](roleEnv, { isInteractive: true }, noop)
  await roleHooks["ui.render"](roleEnv, {}, noop)
  await roleHooks["turn.start"](roleEnv, { turnId: "r-1" }, noop)
  expect(envReads).toBe(1)
  expect(roleHarness.engine.attaches).toEqual([])
})

test("closing the attach stream aborts in-flight reply retries so reconnect starts without stalling", async () => {
  const t = attachHarness({
    reply: () => {
      throw new Error("503 Unavailable")
    },
  })
  const first = await attachedProcess(t)
  first.push({ id: "retry-1", payload: { kind: "notice", text: "wait" } })
  expect(await until(() => t.replies().length > 0)).toBe(true)
  first.end()
  expect(await until(() => t.attaches.length > 1)).toBe(true)
  expect(t.attachment.running).toBe(true)
})

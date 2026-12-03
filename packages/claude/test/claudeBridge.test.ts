import { afterEach, describe, expect, test } from "bun:test"
import { CONFIG_COMMAND_NAME } from "@makina/core/commandText.ts"
import { parseHostCommandArguments, parseHostReplyArguments } from "../src/bridgeArguments.ts"
import { encodedByteLength, isBridgeJson } from "../src/bridgeGuards.ts"
import {
  MAX_BRIDGE_BODY_BYTES,
  MAX_BRIDGE_JSON_DEPTH,
  MAX_PAYLOAD_BYTES,
} from "../src/bridgeProtocol.ts"
import { createBridgeQueue } from "../src/bridgeQueue.ts"
import { MAX_MCP_LINE_BYTES } from "../src/contract.ts"
import {
  acked,
  closeQueues,
  created,
  FIRST_ID,
  NULL_JSON_BYTES,
  newQueue,
  OVERSIZE_ID_LENGTH,
  QUOTED_E_ACUTE_BYTES,
  queueClosed,
  queuedCount,
  recordingSubscriber,
  SECOND_ID,
  seedItem,
} from "./claudeBridgeQueueHarness.ts"
import { BRIDGE_TEST_TOKEN } from "./claudeMcpHarness.ts"

afterEach(closeQueues)

/** The requests two enqueues leave unanswered. */
const SECOND_COUNT = 2

describe("contract, constants and JSON guard", () => {
  test("a bridge call's body may be as long as one line of MCP traffic, so a command's text keeps the room it had", () => {
    expect(MAX_BRIDGE_BODY_BYTES).toBe(MAX_MCP_LINE_BYTES)
  })

  test("encodedByteLength counts UTF-8 bytes, and isBridgeJson refuses non-JSON and over-deep values", () => {
    expect(encodedByteLength("é")).toBe(QUOTED_E_ACUTE_BYTES)
    expect(encodedByteLength(null)).toBe(NULL_JSON_BYTES)
    expect(isBridgeJson({ a: [1, "two", null, true, { b: false }] })).toBe(true)
    const sparse: unknown[] = []
    sparse.length = 1
    for (const value of [undefined, Number.NaN, () => 1, new Date(0), [undefined], sparse]) {
      expect(isBridgeJson(value)).toBe(false)
    }
    let deep: unknown = null
    for (let level = 0; level <= MAX_BRIDGE_JSON_DEPTH; level += 1) {
      deep = [deep]
    }
    expect(isBridgeJson(deep)).toBe(false)
  })
})

describe("argument parsers fail closed", () => {
  test("host_reply accepts a well-formed id and JSON payload, and refuses malformed input", () => {
    const valid = { id: "abc-1", payload: null }
    expect(parseHostReplyArguments({ ...valid, payload: { ok: true } })).toEqual({
      id: "abc-1",
      payload: { ok: true },
    })
    const badIds = [
      "abc",
      "abc-0",
      "abc-01x",
      "a b-1",
      false,
      `${"x".repeat(OVERSIZE_ID_LENGTH)}-1`,
    ]
    for (const id of badIds) {
      expect(parseHostReplyArguments({ ...valid, id })).toEqual({ refusal: "invalid-arguments" })
    }
    expect(parseHostReplyArguments("reply")).toEqual({ refusal: "invalid-arguments" })
    expect(parseHostReplyArguments({ ...valid, payload: undefined })).toEqual({
      refusal: "invalid-arguments",
    })
    expect(parseHostReplyArguments({ id: "abc-1" })).toEqual({ refusal: "invalid-arguments" })
    expect(parseHostReplyArguments({ ...valid, payload: "x".repeat(MAX_PAYLOAD_BYTES) })).toEqual({
      refusal: "payload-too-large",
    })
  })

  test("a body that still carries a credential is refused: the credential travels in the request's header alone", () => {
    expect(
      parseHostReplyArguments({ id: "abc-1", payload: null, token: BRIDGE_TEST_TOKEN }),
    ).toEqual({ refusal: "invalid-arguments" })
    expect(
      parseHostCommandArguments({ name: CONFIG_COMMAND_NAME, args: "", token: BRIDGE_TEST_TOKEN }),
    ).toEqual({
      refusal: "invalid-arguments",
      message: `refused: /${CONFIG_COMMAND_NAME} arguments are invalid; nothing ran`,
    })
  })
})

describe("host_command argument text has no length limit", () => {
  test("an argument text longer than a whole bridge payload is parsed whole", () => {
    const args = "x".repeat(MAX_PAYLOAD_BYTES)
    expect(parseHostCommandArguments({ name: CONFIG_COMMAND_NAME, args })).toEqual({
      name: CONFIG_COMMAND_NAME,
      args,
    })
  })
})

describe("host_command refusals name the command and the cause", () => {
  test("a refused host_command carries its message, naming the command and the cause", () => {
    expect(parseHostCommandArguments({ name: CONFIG_COMMAND_NAME, args: 5 })).toEqual({
      refusal: "invalid-arguments",
      message: `refused: /${CONFIG_COMMAND_NAME} arguments are invalid; nothing ran`,
    })
  })
})

describe("queue lifecycle", () => {
  test("a queue created after its predecessor closed pushes its requests and takes their replies", async () => {
    const predecessor = newQueue()
    await predecessor.close()
    const successor = newQueue()
    expect({ queued: queuedCount(), closed: queueClosed() }).toEqual({ queued: 0, closed: false })
    seedItem(FIRST_ID, { text: "after the predecessor" })
    const { pushed, ends, subscriber } = recordingSubscriber()
    successor.subscribe(subscriber)
    expect(pushed).toEqual([{ id: FIRST_ID, payload: { text: "after the predecessor" } }])
    expect(ends).toEqual([])
    expect(successor.reply({ id: FIRST_ID, payload: null })).toEqual(acked(FIRST_ID))
  })

  test("a detached subscriber is pushed nothing more, and its detach leaves a newer subscriber attached", () => {
    const queue = newQueue()
    const first = recordingSubscriber()
    const detachFirst = queue.subscribe(first.subscriber)
    const second = recordingSubscriber()
    const detachSecond = queue.subscribe(second.subscriber)
    detachFirst()
    queue.enqueue({ kind: "notice", text: "for the newer one" })
    expect(first.pushed).toEqual([])
    expect(second.pushed.map((request) => request.payload)).toEqual([
      { kind: "notice", text: "for the newer one" },
    ])
    detachSecond()
    queue.enqueue({ kind: "notice", text: "for nobody yet" })
    expect(second.pushed).toHaveLength(1)
    expect(second.ends).toEqual([])
    expect(queuedCount()).toBe(SECOND_COUNT)
  })

  test("two queue handles share one registry state", () => {
    const writer = newQueue()
    const reader = createBridgeQueue()
    created.push(reader)
    seedItem(FIRST_ID, "shared")
    seedItem(SECOND_ID, "also shared")
    const { pushed, subscriber } = recordingSubscriber()
    reader.subscribe(subscriber)
    expect(pushed.map((item) => item.id)).toEqual([FIRST_ID, SECOND_ID])
    expect(writer.reply({ id: FIRST_ID, payload: null })).toEqual(acked(FIRST_ID))
  })
})

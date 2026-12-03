import { expect, test } from "bun:test"
import { asRefusal } from "@makina/core/errorMessage.ts"
import { within } from "@makina/core/test/timing.ts"
import { MAX_PAYLOAD_BYTES } from "../src/bridgeProtocol.ts"
import { createBridgeQueue } from "../src/bridgeQueue.ts"
import { createRoleChannel, MAX_OPEN_ROLE_REPLIES, type RoleTurn } from "../src/roleChannel.ts"
import type { RoleRequestPayload } from "../src/roleWire.ts"
import {
  MAX_ROLE_REPLY_UNITS,
  type RoleReplyPart,
  type RoleTurnEnd,
} from "../src/roleWireEvents.ts"
import { recordingSubscriber } from "./claudeBridgeQueueHarness.ts"
import { signal } from "./claudeMcpHarness.ts"

const ADMISSION = "admission-1"
const AGENT = "a0ca25f2c46c5fa89"
const LIST: RoleRequestPayload = { kind: "role.list" }
const HANDLED = { handledBy: "makina-mod" }

/** A channel recording every settled turn. */
function channelOver(queue = createBridgeQueue()) {
  const turns: RoleTurn[] = []
  return { turns, queue, channel: createRoleChannel(queue, (turn) => turns.push(turn)) }
}

/** The part of `total` numbered `index`. */
function part(index: number, total: number, text: string, admissionId = ADMISSION): RoleReplyPart {
  return { kind: "part", admissionId, index, total, text }
}

/** The turn end of a reply of `units` units. */
function end(units: number, fields: Partial<RoleTurnEnd> = {}): RoleTurnEnd {
  return {
    kind: "end",
    admissionId: ADMISSION,
    agentId: AGENT,
    turnId: "turn-1",
    reason: "answer",
    units,
    usage: null,
    unread: null,
    transcript: null,
    ...fields,
  }
}

/** The ids the queue holds for the mod now: those of the requests a subscriber that attaches is pushed. */
function queuedIds(queue: ReturnType<typeof createBridgeQueue>): string[] {
  const { pushed, subscriber } = recordingSubscriber()
  const detach = queue.subscribe(subscriber)
  detach()
  return pushed.map((request) => request.id)
}

test("a request resolves with the mod's reply to it, read as a role answer", async () => {
  const { channel, queue } = channelOver()
  const answer = channel.request(LIST, signal())
  const [id = ""] = queuedIds(queue)
  expect(
    queue.reply({ id, payload: { ...HANDLED, outcome: "listed", agents: [], omitted: 0 } }),
  ).toEqual({ ok: true, id, status: "acked" })
  expect(await within(answer, "role answer")).toEqual({
    outcome: "listed",
    agents: [],
    omitted: 0,
  })
  await queue.close()
})

test("a reply of no known answer rejects naming the request, and the queue moves on", async () => {
  const { channel, queue } = channelOver()
  const answer = channel.request(LIST, signal())
  const [id = ""] = queuedIds(queue)
  queue.reply({ id, payload: { ...HANDLED, outcome: "logged" } })
  await expect(within(answer, "bad answer")).rejects.toThrow(
    asRefusal("the answer to role.list is not one the wire knows"),
  )
  expect(queuedIds(queue)).toEqual([])
  await queue.close()
})

test("a closing queue refuses every request still waiting for its reply", async () => {
  const { channel, queue } = channelOver()
  const answer = channel.request(LIST, signal())
  await queue.close()
  await expect(within(answer, "closed queue")).rejects.toThrow(
    asRefusal("the connection to Claude Code is closed"),
  )
})

test("a cancelled request leaves the queue, so the mod never applies it", async () => {
  const { channel, queue } = channelOver()
  const controller = new AbortController()
  const answer = channel.request(LIST, controller.signal)
  controller.abort()
  await expect(within(answer, "cancelled request")).rejects.toThrow(
    asRefusal("the request was cancelled before the mod answered it"),
  )
  expect(queuedIds(queue)).toEqual([])
  await queue.close()
})

test("a request cancelled before it starts is never queued", async () => {
  const { channel, queue } = channelOver()
  const controller = new AbortController()
  controller.abort()
  await expect(within(channel.request(LIST, controller.signal), "aborted")).rejects.toThrow(
    asRefusal("the request was cancelled before it was queued"),
  )
  expect(queuedIds(queue)).toEqual([])
  await queue.close()
})

test("a request the queue refuses rejects with its reason and queues nothing", async () => {
  const { channel, queue } = channelOver()
  const oversized: RoleRequestPayload = {
    kind: "role.stop",
    agentId: "a".repeat(MAX_PAYLOAD_BYTES),
  }
  await expect(within(channel.request(oversized, signal()), "refused")).rejects.toThrow(
    asRefusal("host request payload is not a known request kind"),
  )
  expect(queuedIds(queue)).toEqual([])
  await queue.close()
})

test("a reply's parts join in order whichever order they arrive in", async () => {
  const { channel, turns, queue } = channelOver()
  expect(channel.receive(part(1, 2, "world"))).toEqual({ ok: true })
  expect(channel.receive(part(0, 2, "hello "))).toEqual({ ok: true })
  expect(channel.receive(end("hello world".length))).toEqual({ ok: true })
  expect(turns).toEqual([
    {
      admissionId: ADMISSION,
      agentId: AGENT,
      turnId: "turn-1",
      reason: "answer",
      usage: null,
      transcript: null,
      text: "hello world",
      failure: undefined,
    },
  ])
  await queue.close()
})

test("a repeated part and a repeated turn end change nothing, so a retried post is harmless", async () => {
  const { channel, turns, queue } = channelOver()
  channel.receive(part(0, 1, "text"))
  expect(channel.receive(part(0, 1, "text"))).toEqual({ ok: true })
  channel.receive(end("text".length))
  expect(channel.receive(end("text".length))).toEqual({ ok: true })
  expect(channel.receive(part(0, 1, "text"))).toEqual({ ok: true })
  expect(turns.map((turn) => turn.text)).toEqual(["text"])
  await queue.close()
})

test("a reply with a gap never stands as a shorter reply", async () => {
  const { channel, turns, queue } = channelOver()
  channel.receive(part(0, 2, "hello "))
  const units = "hello world".length
  const failure = `the reply of ${units} units arrived with a gap`
  expect(channel.receive(end(units))).toEqual({
    ok: false,
    reason: "invalid-arguments",
    message: asRefusal(failure),
  })
  expect(turns.map(({ text, failure: told }) => ({ text, told }))).toEqual([
    { text: "", told: failure },
  ])
  await queue.close()
})

test("a part that contradicts its reply is refused and takes the reply with it", async () => {
  const { channel, turns, queue } = channelOver()
  const total = 2
  channel.receive(part(0, total, "first"))
  const refused = channel.receive(part(0, total, "other"))
  expect(refused).toMatchObject({ ok: false, reason: "invalid-arguments" })
  expect(channel.receive(part(1, total + 1, "second"))).toEqual({ ok: true })
  channel.receive(end("second".length))
  expect(turns[0]?.failure).toContain("gap")
  await queue.close()
})

test("a reply past the bound is refused whole, however many units reached the engine", async () => {
  const { channel, turns, queue } = channelOver()
  const units = MAX_ROLE_REPLY_UNITS + 1
  expect(channel.receive(end(units))).toMatchObject({ ok: false })
  expect(turns[0]?.failure).toBe(`the reply of ${units} units exceeds ${MAX_ROLE_REPLY_UNITS}`)
  expect(turns[0]?.text).toBe("")
  await queue.close()
})

test("a turn the mod could not read reaches the engine with why", async () => {
  const { channel, turns, queue } = channelOver()
  expect(channel.receive(end(0, { unread: "no agent" }))).toMatchObject({ ok: false })
  expect(turns[0]?.failure).toBe("no agent")
  await queue.close()
})

test("a turn no admission opened settles with no reply, every time it is heard", async () => {
  const { channel, turns, queue } = channelOver()
  expect(channel.receive(end(0, { admissionId: null }))).toEqual({ ok: true })
  expect(channel.receive(end(0, { admissionId: null, turnId: "turn-2" }))).toEqual({ ok: true })
  expect(turns.map(({ admissionId, turnId, text }) => ({ admissionId, turnId, text }))).toEqual([
    { admissionId: null, turnId: "turn-1", text: "" },
    { admissionId: null, turnId: "turn-2", text: "" },
  ])
  await queue.close()
})

test("past its bound the channel drops the oldest open reply, whose end then reports a gap", async () => {
  const { channel, turns, queue } = channelOver()
  channel.receive(part(0, 1, "text"))
  for (const number of Array.from({ length: MAX_OPEN_ROLE_REPLIES }, (_, index) => index)) {
    channel.receive(part(0, 1, "other", `admission-${number + 2}`))
  }
  channel.receive(end("text".length))
  expect(turns[0]?.failure).toContain("gap")
  await queue.close()
})

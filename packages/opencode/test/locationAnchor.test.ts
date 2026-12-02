import { expect, test } from "bun:test"
import { PARENT_ID_KEY, PROVIDER_ID_KEY, SESSION_ID_FIELD } from "@makina/core/externalKeys.ts"
import { pollUntil, within } from "@makina/core/test/timing.ts"
import {
  ANCHOR_FRAME,
  isAnchorTranscript,
  type LocationAnchorOptions,
  MAX_ANCHOR_STARTS,
  type OpenCodeSessionApi,
  startLocationAnchor,
} from "../src/locationAnchor.ts"

const POLLS = 200
const POLL_MS = 5
const PARENT_MODEL = { [PROVIDER_ID_KEY]: "test", id: "chosen" }
const PARENT_DIRECTORY = "/repo/parent"

interface AnchorHost {
  api: OpenCodeSessionApi
  calls: string[]
  created: Record<string, unknown>[]
}

/**
 * A host whose anchor turns reach the hold once admitted and keep executing
 * until interrupted; `endEarly` ends every turn at once, as a user stop would.
 */
function anchorHost(options: { endEarly?: boolean; promptFailure?: Error } = {}): AnchorHost {
  const calls: string[] = []
  const created: Record<string, unknown>[] = []
  const engagements = new Map<string, () => void>()
  const endings = new Map<string, () => void>()
  const api = {
    get: () => Promise.resolve({ model: PARENT_MODEL, directory: PARENT_DIRECTORY }),
    create: (input: Record<string, unknown>) => {
      created.push(input)
      return Promise.resolve({ id: `anchor-${created.length}` })
    },
    prompt: (input: { [SESSION_ID_FIELD]: string; text: string }) => {
      calls.push(`prompt ${input.sessionID}`)
      if (options.promptFailure) {
        return Promise.reject(options.promptFailure)
      }
      queueMicrotask(() => engagements.get(input.sessionID)?.())
      return Promise.resolve({})
    },
    wait: (input: { [SESSION_ID_FIELD]: string }, waitOptions?: { signal?: AbortSignal }) => {
      if (options.endEarly) {
        return Promise.resolve()
      }
      return new Promise<void>((resolve) => {
        endings.set(input.sessionID, resolve)
        waitOptions?.signal?.addEventListener("abort", () => resolve(), { once: true })
      })
    },
    interrupt: (input: { [SESSION_ID_FIELD]: string }) => {
      calls.push(`interrupt ${input.sessionID}`)
      endings.get(input.sessionID)?.()
      return Promise.resolve()
    },
    remove: (input: { [SESSION_ID_FIELD]: string }) => {
      calls.push(`remove ${input.sessionID}`)
      return Promise.resolve()
    },
    holdExecution: (input: { [SESSION_ID_FIELD]: string }) => {
      const engaged = Promise.withResolvers<void>()
      engagements.set(input.sessionID, engaged.resolve)
      return {
        engaged: engaged.promise,
        release: () => {
          calls.push(`release ${input.sessionID}`)
        },
      }
    },
  } as unknown as OpenCodeSessionApi
  return { api, calls, created }
}

function recorder() {
  const held: string[] = []
  const lost: string[] = []
  const failures: string[] = []
  const options: LocationAnchorOptions = {
    [PARENT_ID_KEY]: "parent",
    title: "Makina run 0001-result · keeps this location loaded",
    onHeld: (sessionId) => held.push(sessionId),
    onLost: (message) => lost.push(message),
    onFailure: (message) => failures.push(message),
  }
  return { options, held, lost, failures }
}

test("an anchor holds its parent's location until stopped, then is interrupted and released, and its session is kept", async () => {
  const host = anchorHost()
  const events = recorder()
  const stop = startLocationAnchor(host.api, events.options)
  expect(
    await pollUntil(() => events.held.length === 1, { attempts: POLLS, intervalMs: POLL_MS }),
  ).toBe(true)
  expect(host.created).toEqual([
    {
      title: events.options.title,
      parentId: "parent",
      directory: PARENT_DIRECTORY,
      rules: [],
      model: PARENT_MODEL,
    },
  ])
  expect(host.calls).toEqual(["prompt anchor-1"])
  await within(stop(), "the anchor to stop")
  // The session stays: the run's role sessions are its children, and removing it would remove them.
  expect(host.calls).toEqual(["prompt anchor-1", "interrupt anchor-1", "release anchor-1"])
  expect(events.held).toEqual(["anchor-1"])
  expect(events.lost).toEqual([])
  expect(events.failures).toEqual([])
})

test("an anchor prompt carries the anchor frame its transcript is recognized by", async () => {
  const host = anchorHost()
  const texts: string[] = []
  const prompt = host.api.prompt.bind(host.api)
  host.api.prompt = (input, options) => {
    texts.push(input.text)
    return prompt(input, options)
  }
  const events = recorder()
  const stop = startLocationAnchor(host.api, events.options)
  await pollUntil(() => events.held.length === 1, { attempts: POLLS, intervalMs: POLL_MS })
  await stop()
  expect(texts).toEqual([`${ANCHOR_FRAME}\n${events.options.title}`])
  expect(isAnchorTranscript([{ role: "user", content: [{ type: "text", text: texts[0] }] }])).toBe(
    true,
  )
})

test("anchors that stop executing early are replaced up to the start cap, then the failure is reported once", async () => {
  const host = anchorHost({ endEarly: true })
  const events = recorder()
  const stop = startLocationAnchor(host.api, events.options)
  expect(
    await pollUntil(() => events.failures.length === 1, { attempts: POLLS, intervalMs: POLL_MS }),
  ).toBe(true)
  expect(host.created).toHaveLength(MAX_ANCHOR_STARTS)
  expect(events.lost).toEqual(
    new Array(MAX_ANCHOR_STARTS).fill("the anchor session stopped executing"),
  )
  expect(events.failures).toEqual([
    `the anchor session stopped executing; ${MAX_ANCHOR_STARTS} anchor sessions ended before the run settled`,
  ])
  // Every early anchor was still released, and kept with whatever roles it parented.
  for (let index = 1; index <= MAX_ANCHOR_STARTS; index += 1) {
    expect(host.calls).toContain(`release anchor-${index}`)
    expect(host.calls).not.toContain(`remove anchor-${index}`)
  }
  await stop()
})

test("an anchor whose prompt is refused is still released and removed, and names the refusal", async () => {
  const host = anchorHost({ promptFailure: new Error("prompt admission refused") })
  const events = recorder()
  const stop = startLocationAnchor(host.api, events.options)
  expect(
    await pollUntil(() => events.failures.length === 1, { attempts: POLLS, intervalMs: POLL_MS }),
  ).toBe(true)
  expect(events.held).toEqual([])
  expect(events.lost[0]).toBe("prompt admission refused")
  const firstAnchor = [
    "prompt anchor-1",
    "interrupt anchor-1",
    "release anchor-1",
    "remove anchor-1",
  ]
  expect(host.calls.slice(0, firstAnchor.length)).toEqual(firstAnchor)
  await stop()
})

test("a session adapter without execution holds reports the failure and creates no anchor", async () => {
  const host = anchorHost()
  const events = recorder()
  await startLocationAnchor({ ...host.api, holdExecution: undefined }, events.options)()
  expect(events.failures).toEqual(["the session adapter cannot hold a session's execution"])
  expect(host.created).toEqual([])
})

test("only a transcript opening with an anchor prompt is an anchor transcript", () => {
  const anchor = { role: "user", content: [{ type: "text", text: `${ANCHOR_FRAME}\nrun` }] }
  expect(isAnchorTranscript([anchor])).toBe(true)
  expect(isAnchorTranscript([anchor, { role: "assistant", content: [] }])).toBe(true)
  expect(isAnchorTranscript([])).toBe(false)
  expect(isAnchorTranscript([{ ...anchor, role: "assistant" }])).toBe(false)
  expect(
    isAnchorTranscript([
      { role: "user", content: [{ type: "text", text: `quoted ${ANCHOR_FRAME}` }] },
    ]),
  ).toBe(false)
  expect(isAnchorTranscript([{ role: "user", content: "text" }])).toBe(false)
})

import { expect, mock, test } from "bun:test"
import { promptAndExtract } from "../src/promptTurn.ts"
import { SessionInterruptedError } from "../src/sessionInterruptedError.ts"
import type { TranscriptMessage } from "../src/sessionShapes.ts"
import { SessionStallError } from "../src/sessionStallError.ts"
import {
  HOST_REQUEST_TIMEOUT_MESSAGE,
  type PromptOptions,
  type SessionApi,
  TURN_INTERRUPTED_MESSAGE,
} from "../src/sessions.ts"
import { TransientError } from "../src/transientError.ts"
import { within } from "./timing.ts"

const REQUEST_TIMEOUT_MS = 15
const ACTIVITY_PROBE_PHASES = ["initial", "renewed"] as const
const ACTIVITY_RESULT_MS = 2500

function hungActivityTurn(phase: (typeof ACTIVITY_PROBE_PHASES)[number]) {
  const stalled = Promise.withResolvers<AbortSignal | undefined>()
  const promptRow: TranscriptMessage = { type: "user", id: "prompt-1", text: "hi" }
  const replyRow: TranscriptMessage = { type: "assistant", id: "reply-1", text: "done" }
  let admitted = false
  let finished = false
  const prompt = mock(() => {
    admitted = true
    return Promise.resolve({ id: promptRow.id })
  })
  const context = mock(() => {
    if (finished) {
      return Promise.resolve([promptRow, replyRow])
    }
    if (admitted) {
      return Promise.resolve([promptRow])
    }
    return Promise.resolve([])
  })
  const interrupt = mock(() => Promise.resolve())
  const wait = mock(() => {
    if (phase === "renewed") {
      return Promise.reject(new TransientError(HOST_REQUEST_TIMEOUT_MESSAGE))
    }
    finished = true
    return Promise.resolve()
  })
  let firstProbe = true
  const activity = mock((_input: unknown, options?: { signal?: AbortSignal }) => {
    if (phase === "renewed" && firstProbe) {
      firstProbe = false
      return 1
    }
    stalled.resolve(options?.signal)
    return new Promise(() => undefined)
  })
  const api = { context, prompt, wait, activity, interrupt } as unknown as SessionApi
  const turn = (options: Pick<PromptOptions, "requestTimeoutMs" | "signal">) =>
    promptAndExtract(api, "sess-1", "hi", {
      retries: 0,
      backoffMs: REQUEST_TIMEOUT_MS,
      stallTimeoutMs: 0,
      ...options,
    })
  return { turn, started: stalled.promise, context, prompt, interrupt, activity }
}

test("an unresponsive initial activity probe times out and the admitted turn can finish", async () => {
  const role = hungActivityTurn("initial")
  const result = role.turn({ requestTimeoutMs: REQUEST_TIMEOUT_MS })
  const requestSignal = await within(role.started, "initial activity probe")
  expect(await within(result, "turn reply after the activity timeout", ACTIVITY_RESULT_MS)).toBe(
    "done",
  )
  expect(requestSignal?.aborted).toBe(true)
  expect(role.prompt).toHaveBeenCalledTimes(1)
  expect(role.interrupt).not.toHaveBeenCalled()
})

test("an unresponsive renewed activity probe times out and transcript evidence can diagnose a stall", async () => {
  const role = hungActivityTurn("renewed")
  const result = role.turn({ requestTimeoutMs: REQUEST_TIMEOUT_MS })
  const requestSignal = await within(role.started, "renewed activity probe")
  const observed = within(result, "stall after the activity timeout", ACTIVITY_RESULT_MS)
  await expect(observed).rejects.toBeInstanceOf(SessionStallError)
  await expect(observed).rejects.toThrow("session turn stalled with no transcript activity")
  expect(requestSignal?.aborted).toBe(true)
  expect(role.activity).toHaveBeenCalledTimes(2)
  expect(role.prompt).toHaveBeenCalledTimes(1)
  expect(role.context).toHaveBeenCalledTimes(2)
  expect(role.interrupt).toHaveBeenCalledTimes(1)
})

test.each(ACTIVITY_PROBE_PHASES)(
  "a stop interrupts a turn during its %s activity probe",
  async (phase) => {
    const controller = new AbortController()
    const role = hungActivityTurn(phase)
    const result = role.turn({ signal: controller.signal })
    const requestSignal = await within(role.started, `${phase} activity probe`)
    const observed = within(
      result,
      `interruption during the ${phase} activity probe`,
      ACTIVITY_RESULT_MS,
    )
    controller.abort()
    await expect(observed).rejects.toBeInstanceOf(SessionInterruptedError)
    await expect(observed).rejects.toThrow(TURN_INTERRUPTED_MESSAGE)
    expect(requestSignal?.aborted).toBe(true)
    expect(role.prompt).toHaveBeenCalledTimes(1)
    expect(role.context).toHaveBeenCalledTimes(1)
    expect(role.interrupt).toHaveBeenCalledTimes(1)
  },
)

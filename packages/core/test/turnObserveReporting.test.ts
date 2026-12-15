import { expect, test } from "bun:test"
import { isRecoverableRoleSession, roleSessionLossLabel } from "../src/factoryRoleSessions.ts"
import { promptAndExtract } from "../src/promptTurn.ts"
import { SessionStallError } from "../src/sessionStallError.ts"
import {
  readTurnMessages,
  reportingWait,
  type TurnContext,
  WAIT_NOTICE_INTERVAL_MS,
} from "../src/turnObserve.ts"
import { DEFAULT_TURN_STALL_MS } from "../src/turnObserveWait.ts"
import { pollUntil } from "./timing.ts"

const TICK_MS = 5
const MIN_TICKS = 2
/** How long a test waits for a reporter's ticks, however late a loaded machine runs its timers. */
const TICKS_POLL = { attempts: 1000, intervalMs: TICK_MS }

/** A wait the test settles itself, so no timer decides how many ticks it sees. */
function heldWork(): {
  work: Promise<unknown>
  resolve: (value: unknown) => void
  reject: (error: unknown) => void
} {
  let resolve: (value: unknown) => void = () => undefined
  let reject: (error: unknown) => void = () => undefined
  const work = new Promise((settle, fail) => {
    resolve = settle
    reject = fail
  })
  return { work, resolve, reject }
}

/**
 * Wait until a second reporter with the same interval, armed after the first wait settled, has ticked
 * {@link MIN_TICKS} times, answering whether it did: a tick the first wait still had armed would have come before them.
 */
async function laterTicks(): Promise<boolean> {
  const later: number[] = []
  const control = heldWork()
  const waiting = reportingWait((elapsed) => later.push(elapsed), control.work, TICK_MS)
  const ticked = await pollUntil(() => later.length >= MIN_TICKS, TICKS_POLL)
  control.resolve(undefined)
  await waiting
  return ticked
}

test("a long wait reports its elapsed time while it runs and stops reporting once it settles", async () => {
  const ticks: number[] = []
  const held = heldWork()
  const result = reportingWait((elapsed) => ticks.push(elapsed), held.work, TICK_MS)
  expect(await pollUntil(() => ticks.length >= MIN_TICKS, TICKS_POLL)).toBe(true)
  held.resolve("settled")
  expect(await result).toBe("settled")
  expect(ticks.every((elapsed, index) => index === 0 || elapsed >= (ticks[index - 1] ?? 0))).toBe(
    true,
  )
  const settledCount = ticks.length
  expect(await laterTicks()).toBe(true)
  expect(ticks).toHaveLength(settledCount)
})

test("a wait with no reporter returns the work's result without ticking", async () => {
  expect(await reportingWait(undefined, Promise.resolve("done"), TICK_MS)).toBe("done")
})

test("a failed wait rejects with its own error and stops reporting", async () => {
  const ticks: number[] = []
  const failure = new Error("wait failed")
  const held = heldWork()
  const failed = reportingWait((elapsed) => ticks.push(elapsed), held.work, TICK_MS)
  expect(await pollUntil(() => ticks.length > 0, TICKS_POLL)).toBe(true)
  held.reject(failure)
  await expect(failed).rejects.toBe(failure)
  const failedCount = ticks.length
  expect(await laterTicks()).toBe(true)
  expect(ticks).toHaveLength(failedCount)
})

const STALL_MS = 25
const STALL_SLICE_MS = 15
const EXPECTED_STALL_CONTEXT_CALLS = 3

test("waitForTurn renews when transcript activity advances and throws a recoverable SessionStallError once activity stalls", async () => {
  let waits = 0
  let contextCalls = 0
  const baseline = [{ id: "m1", type: "user", text: "hi" }]
  const progressed = [
    { id: "m1", type: "user", text: "hi" },
    { id: "m2", type: "assistant", text: "working" },
  ]
  const api = {
    context: () => {
      contextCalls += 1
      if (contextCalls === 1) {
        return Promise.resolve(baseline)
      }
      return Promise.resolve(progressed)
    },
    prompt: () => Promise.resolve({ id: "m1" }),
    wait: (_input: unknown, options?: { signal?: AbortSignal }) => {
      waits += 1
      return new Promise((_resolve, reject) => {
        options?.signal?.addEventListener("abort", () => reject(new Error("aborted")), {
          once: true,
        })
      })
    },
  }
  const turnContext: TurnContext = {
    api: api as unknown as TurnContext["api"],
    sessionId: "sess-1",
    text: "hi",
    recovery: false,
    options: {
      retries: 0,
      backoffMs: 10,
      requestTimeoutMs: STALL_SLICE_MS,
      stallTimeoutMs: STALL_MS,
    },
    state: {
      admissionId: "adm-1",
      submitted: false,
      baselineCaptured: false,
      previousIds: new Set(),
      countedIds: new Set(),
    },
  }
  await expect(readTurnMessages(turnContext, 0, new AbortController().signal)).rejects.toThrow(
    SessionStallError,
  )
  expect(waits).toBeGreaterThanOrEqual(MIN_TICKS)
  expect(contextCalls).toBe(EXPECTED_STALL_CONTEXT_CALLS)
  expect(DEFAULT_TURN_STALL_MS).toBeGreaterThan(WAIT_NOTICE_INTERVAL_MS)
  expect(isRecoverableRoleSession(new SessionStallError("stalled"))).toBe(true)
  expect(roleSessionLossLabel(new SessionStallError("stalled"))).toBe("stalled with no activity")
})

test("waitForTurn excludes the submitted prompt from baseline so an immediate hang fails in one stallTimeoutMs", async () => {
  let contextCalls = 0
  let interrupted = 0
  const notices: string[] = []
  const api = {
    context: () => {
      contextCalls += 1
      if (contextCalls === 1) {
        return Promise.resolve([])
      }
      return Promise.resolve([{ id: "prompt-1", type: "user", text: "hi" }])
    },
    prompt: () => Promise.resolve({ id: "prompt-1" }),
    interrupt: () => {
      interrupted += 1
      return Promise.resolve()
    },
    wait: (_input: unknown, options?: { signal?: AbortSignal }) =>
      new Promise((_resolve, reject) => {
        options?.signal?.addEventListener("abort", () => reject(new Error("aborted")), {
          once: true,
        })
      }),
  }
  await expect(
    promptAndExtract(api as unknown as TurnContext["api"], "sess-1", "hi", {
      retries: 2,
      backoffMs: 10,
      requestTimeoutMs: STALL_SLICE_MS,
      stallTimeoutMs: STALL_MS,
      onNotice: (text) => notices.push(text),
    }),
  ).rejects.toThrow(SessionStallError)
  expect(contextCalls).toBe(2)
  expect(interrupted).toBe(1)
  expect(notices).toContain("Stopping the stalled role's turn.")
})

test("waitForTurn treats advancing host activity as live progress even when transcript stays at [user]", async () => {
  let contextCalls = 0
  let activityToken = 1
  let waits = 0
  let settled = false
  const api = {
    activity: () => activityToken,
    context: () => {
      contextCalls += 1
      if (contextCalls === 1) {
        return Promise.resolve([])
      }
      const rows: Array<{ id: string; type: string; text: string; finish?: string }> = [
        { id: "prompt-1", type: "user", text: "hi" },
      ]
      if (settled) {
        rows.push({ id: "reply-1", type: "assistant", text: "done", finish: "stop" })
      }
      return Promise.resolve(rows)
    },
    prompt: () => Promise.resolve({ id: "prompt-1" }),
    wait: (_input: unknown, options?: { signal?: AbortSignal }) => {
      waits += 1
      if (waits >= EXPECTED_STALL_CONTEXT_CALLS) {
        settled = true
        return Promise.resolve()
      }
      activityToken += 1
      return new Promise((_resolve, reject) => {
        options?.signal?.addEventListener("abort", () => reject(new Error("aborted")), {
          once: true,
        })
      })
    },
  }
  const reply = await promptAndExtract(api as unknown as TurnContext["api"], "sess-1", "hi", {
    retries: 0,
    backoffMs: 10,
    requestTimeoutMs: STALL_SLICE_MS,
    stallTimeoutMs: STALL_MS,
  })
  expect(reply).toBe("done")
  expect(contextCalls).toBe(2)
})

test("waitForTurn stalls in one stallTimeoutMs after an early host-activity bump and preserves SessionStallError when interrupt fails", async () => {
  let activityToken = 1
  let waits = 0
  let contextCalls = 0
  const api = {
    activity: () => activityToken,
    context: () => {
      contextCalls += 1
      if (contextCalls === 1) {
        return Promise.resolve([])
      }
      return Promise.resolve([
        { id: "prompt-1", type: "user", text: "hi" },
        { id: "tool-1", type: "assistant", text: "ran tool" },
      ])
    },
    prompt: () => Promise.resolve({ id: "prompt-1" }),
    interrupt: () => Promise.reject(new Error("interrupt failed")),
    wait: (_input: unknown, options?: { signal?: AbortSignal }) => {
      waits += 1
      if (waits === 1) {
        activityToken = 2
      }
      return new Promise((_resolve, reject) => {
        options?.signal?.addEventListener("abort", () => reject(new Error("aborted")), {
          once: true,
        })
      })
    },
  }
  await expect(
    promptAndExtract(api as unknown as TurnContext["api"], "sess-1", "hi", {
      retries: 0,
      backoffMs: 10,
      requestTimeoutMs: STALL_SLICE_MS,
      stallTimeoutMs: STALL_MS,
    }),
  ).rejects.toThrow(SessionStallError)
  expect(waits).toBeLessThanOrEqual(EXPECTED_STALL_CONTEXT_CALLS + 1)
})

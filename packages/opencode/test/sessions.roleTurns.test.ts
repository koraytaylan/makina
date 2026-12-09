import { expect, test } from "bun:test"
import { CHILD_SESSION_ID_KEY, SESSION_ID_FIELD } from "@makina/core/externalKeys.ts"
import { promptAndExtract } from "@makina/core/promptTurn.ts"
import {
  planningRoleApi,
  roleMilestone,
  takeActivityWarnings,
} from "@makina/core/sessionActivity.ts"
import type { SessionApi } from "@makina/core/sessions.ts"
import { within } from "@makina/core/test/timing.ts"
import { OPENCODE_MODEL_GRAMMAR } from "../src/modelGrammar.ts"
import { Fake } from "./fakeSessionApi.ts"
import { SHORT_TURN_TIMEOUT_MS } from "./sessionsHarness.ts"

const EXPIRED_WAIT_SLICES = 2

const EXPECTED_WAIT_SLICES = EXPIRED_WAIT_SLICES + 1

const LONG_BACKOFF_MS = 60_000

test.each(["developer", "reviewer", "architect"])(
  "%s turns renew expired wait requests by default without interrupting or resubmitting work",
  async (role) => {
    const api = new Fake()
    const sessionApi: SessionApi = api
    const signals: AbortSignal[] = []
    const interrupted: string[] = []
    let waits = 0
    sessionApi.wait = (_input, options) => {
      waits += 1
      if (waits > EXPIRED_WAIT_SLICES) {
        return Promise.resolve()
      }
      const signal = options?.signal
      if (!signal) {
        throw new Error("observation must be cancellable")
      }
      signals.push(signal)
      return new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true })
      })
    }
    sessionApi.interrupt = ({ sessionID }) => {
      interrupted.push(sessionID)
      return Promise.resolve()
    }
    expect(
      await promptAndExtract(api, role, "keep working", {
        retries: 0,
        backoffMs: 0,
        requestTimeoutMs: SHORT_TURN_TIMEOUT_MS,
      }),
    ).toBe("reply to: keep working")
    expect(waits).toBe(EXPECTED_WAIT_SLICES)
    expect(signals.every((signal) => signal.aborted)).toBe(true)
    expect(api.prompts).toHaveLength(1)
    expect(interrupted).toEqual([])
  },
)

test("unbounded turns still bound stalled host requests without assigning a developer deadline", async () => {
  const api = new Fake()
  const sessionApi: SessionApi = api
  let signal: AbortSignal | undefined
  sessionApi.context = (_input: unknown, options?: { signal?: AbortSignal }) => {
    signal = options?.signal
    return new Promise(() => undefined)
  }
  await expect(
    promptAndExtract(api, "developer", "work", {
      retries: 0,
      backoffMs: 0,
      requestTimeoutMs: SHORT_TURN_TIMEOUT_MS,
    }),
  ).rejects.toThrow("host request timed out")
  expect(signal?.aborted).toBe(true)
  expect(api.prompts).toEqual([])
})

test("unbounded turns retry transport failures without resubmitting admitted work", async () => {
  const api = new Fake()
  let waits = 0
  api.wait = () => {
    waits += 1
    if (waits === 1) {
      return Promise.reject(new Error("wait transport failed"))
    }
    return Promise.resolve()
  }
  expect(
    await promptAndExtract(api, "developer", "work", {
      retries: 1,
      backoffMs: 0,
      requestTimeoutMs: SHORT_TURN_TIMEOUT_MS,
    }),
  ).toBe("reply to: work")
  expect(api.prompts).toHaveLength(1)
  expect(waits).toBe(2)
})

test("a developer without a turn deadline can still be explicitly interrupted", async () => {
  const api = new Fake()
  const sessionApi: SessionApi = api
  const waiting = Promise.withResolvers<void>()
  const interrupted = Promise.withResolvers<void>()
  sessionApi.wait = () => {
    waiting.resolve()
    return interrupted.promise
  }
  sessionApi.interrupt = () => {
    interrupted.reject(new Error("developer explicitly interrupted"))
    return Promise.resolve()
  }
  const turn = promptAndExtract(api, "developer", "work", {
    retries: 0,
    backoffMs: 0,
    requestTimeoutMs: SHORT_TURN_TIMEOUT_MS,
  })
  const cancelled = waiting.promise.then(() =>
    sessionApi.interrupt?.({ [SESSION_ID_FIELD]: "developer", resume: false }),
  )
  await expect(turn).rejects.toThrow("developer explicitly interrupted")
  await cancelled
  expect(api.prompts).toHaveLength(1)
})

test("a task tool's cancellation signal interrupts its unbounded developer without waiting for a deadline", async () => {
  const api = new Fake()
  const sessionApi: SessionApi = api
  const ready = Promise.withResolvers<void>()
  const stopped: string[] = []
  const controller = new AbortController()
  sessionApi.wait = () => {
    ready.resolve()
    return new Promise(() => undefined)
  }
  sessionApi.interrupt = ({ sessionID }) => {
    stopped.push(sessionID)
    return Promise.resolve()
  }
  const turn = promptAndExtract(api, "developer", "work", {
    retries: 0,
    backoffMs: 0,
    signal: controller.signal,
  })
  const cancel = ready.promise.then(() => controller.abort())
  await expect(turn).rejects.toThrow("session turn interrupted")
  await cancel
  expect(stopped).toEqual(["developer"])
  expect(api.prompts).toHaveLength(1)
})

test("planning role activity is returned via tool results instead of breaking the planning chat's loop with new inputs", async () => {
  const messages: Record<string, unknown>[] = []
  const api = new Fake()
  const sessionApi: SessionApi = api
  sessionApi.synthetic = (input) => {
    messages.push(input)
    return Promise.resolve()
  }
  const scoped = planningRoleApi(api, "planning-chat")
  await roleMilestone(scoped, "planning-chat", "author finished")
  await roleMilestone(scoped, "main", "task finished")
  await scoped.prompt({ [SESSION_ID_FIELD]: "developer", text: "build" })
  expect(messages).toHaveLength(1)
  expect(messages[0]?.sessionID).toBe("main")
  expect(api.prompts).toHaveLength(1)
})

test("scoped planning activity warnings remain visible through the original host API", async () => {
  const api: SessionApi = new Fake()
  api.synthetic = () => Promise.reject(new Error("delivery failed"))
  const scoped = planningRoleApi(api, "planning-chat")
  await roleMilestone(scoped, "main", "task finished")
  expect(takeActivityWarnings(api, "main")).toEqual(["delivery failed"])
})

test("explicit cancellation interrupts unbounded role retry backoff without admitting another turn", async () => {
  const api = new Fake()
  const sessionApi: SessionApi = api
  const failed = Promise.withResolvers<void>()
  const controller = new AbortController()
  const interrupted: string[] = []
  sessionApi.wait = () => {
    failed.resolve()
    return Promise.reject(new Error("transport failed"))
  }
  sessionApi.interrupt = ({ sessionID }) => {
    interrupted.push(sessionID)
    return Promise.resolve()
  }
  const turn = promptAndExtract(api, "developer", "work", {
    retries: 1,
    backoffMs: LONG_BACKOFF_MS,
    signal: controller.signal,
  })
  await within(failed.promise, "the failed first prompt")
  const timer = setTimeout(() => controller.abort(), SHORT_TURN_TIMEOUT_MS)
  try {
    await expect(turn).rejects.toThrow("session turn interrupted")
  } finally {
    clearTimeout(timer)
  }
  expect(interrupted).toEqual(["developer"])
  expect(api.prompts).toHaveLength(1)
})

test("role milestones steer the existing turn without queuing follow-ups or waking an idle chat", async () => {
  const messages: Record<string, unknown>[] = []
  const api = {
    modelGrammar: OPENCODE_MODEL_GRAMMAR,
    synthetic: (input: Record<string, unknown>) => {
      messages.push(input)
      return Promise.resolve(undefined)
    },
  } as unknown as SessionApi
  await roleMilestone(api, "parent", "review started", { [CHILD_SESSION_ID_KEY]: "child" })
  expect(messages[0]).toMatchObject({
    [SESSION_ID_FIELD]: "parent",
    description: "review started",
    resume: false,
    delivery: "steer",
    metadata: { [CHILD_SESSION_ID_KEY]: "child", source: "makina" },
  })
})

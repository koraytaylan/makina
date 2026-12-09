import { expect, spyOn, test } from "bun:test"
import { CHILD_SESSION_ID_KEY, SESSION_ID_FIELD } from "@makina/core/externalKeys.ts"
import { promptAndExtract } from "@makina/core/promptTurn.ts"
import { finishRoleSession } from "@makina/core/roleFinish.ts"
import { resolveRoleModels, selectedSessionModel } from "@makina/core/roleModels.ts"
import {
  framedKind,
  notifier,
  roleMilestone,
  startActivityHeartbeat,
  takeActivityWarnings,
  unframed,
} from "@makina/core/sessionActivity.ts"
import type { SessionApi } from "@makina/core/sessions.ts"
import { pollUntil } from "@makina/core/test/timing.ts"
import { OPENCODE_MODEL_GRAMMAR } from "../src/modelGrammar.ts"
import { Fake } from "./fakeSessionApi.ts"
import { HEARTBEAT_QUEUE_MS, SHORT_TURN_TIMEOUT_MS } from "./sessionsHarness.ts"

const HOURS_LONG_PROOF_MS = 28_800_000

const HEARTBEAT_INTERVAL_MS = 5

/** How long a test waits for the heartbeat's beats: about five seconds. */
const HEARTBEAT_POLL = { attempts: 500, intervalMs: 10 }

const HEARTBEAT_MIN_CALLS = 2

test("long tool activity heartbeats report progress and milestones, never renaming the session, until work settles", async () => {
  const messages: Record<string, unknown>[] = []
  const progress: Record<string, unknown>[] = []
  const api = {
    modelGrammar: OPENCODE_MODEL_GRAMMAR,
    synthetic: async (input: Record<string, unknown>) => {
      messages.push(input)
      await Bun.sleep(HEARTBEAT_QUEUE_MS)
    },
  } as unknown as SessionApi
  const stop = startActivityHeartbeat(api, "main", "still working", {
    intervalMs: HEARTBEAT_INTERVAL_MS,
    notify: true,
    progress: (update) => {
      progress.push(update)
      return Promise.resolve()
    },
  })
  try {
    expect(
      await pollUntil(
        () => messages.length >= HEARTBEAT_MIN_CALLS && progress.length >= HEARTBEAT_MIN_CALLS,
        HEARTBEAT_POLL,
      ),
    ).toBe(true)
  } finally {
    stop()
  }
  const delivered = messages.length
  await Bun.sleep(HEARTBEAT_QUEUE_MS)
  expect(messages.length).toBe(delivered)
  expect(messages.length).toBeGreaterThanOrEqual(HEARTBEAT_MIN_CALLS)
  expect(progress.length).toBeGreaterThanOrEqual(HEARTBEAT_MIN_CALLS)
  expect(messages[0]).toMatchObject({
    [SESSION_ID_FIELD]: "main",
    description: "still working",
    resume: false,
  })
})

test("visible activity descriptions preserve multiline task reports rather than a generic label", async () => {
  const messages: Record<string, unknown>[] = []
  const api = {
    modelGrammar: OPENCODE_MODEL_GRAMMAR,
    synthetic: (input: Record<string, unknown>) => {
      messages.push(input)
      return Promise.resolve(undefined)
    },
  } as unknown as SessionApi
  const report = "Task add-result done: landed as abc\nProof passed; independent review accepted."
  await roleMilestone(api, "parent", report, { task: "add-result", stage: "done" })
  expect(messages[0]?.description).toBe(report)
  expect(messages[0]?.text).toBe(
    `[makina activity — informational only; the host owns execution]\n${report}`,
  )
  expect(messages[0]).toMatchObject({ resume: false, delivery: "steer" })
})

test("activity delivery errors are deduplicated and reported without changing execution", async () => {
  const api = {
    modelGrammar: OPENCODE_MODEL_GRAMMAR,
    synthetic: () => Promise.reject(new Error("delivery failed")),
  } as unknown as SessionApi
  await roleMilestone(api, "parent", "started")
  await roleMilestone(api, "parent", "finished")
  expect(takeActivityWarnings(api, "parent")).toEqual(["delivery failed"])
  expect(takeActivityWarnings(api, "parent")).toEqual([])
})

test("a stalled interrupt is bounded and explicitly reports unconfirmed cancellation", async () => {
  const api = new Fake()
  const sessionApi: SessionApi = api
  sessionApi.interrupt = () => new Promise(() => undefined)
  await expect(finishRoleSession(api, "parent", "child", SHORT_TURN_TIMEOUT_MS)).rejects.toThrow(
    "cannot confirm interruption",
  )
})

test("hours-long work and completion retries have no overall deadline", async () => {
  const api = new Fake()
  const sessionApi: SessionApi = api
  let now = Date.now()
  const clock = spyOn(Date, "now").mockImplementation(() => now)
  let waits = 0
  const interrupted: string[] = []
  sessionApi.wait = () => {
    waits += 1
    now += HOURS_LONG_PROOF_MS
    if (waits === 1) {
      return Promise.reject(new Error("temporary wait failure"))
    }
    return Promise.resolve()
  }
  sessionApi.interrupt = ({ sessionID }) => {
    interrupted.push(sessionID)
    return Promise.resolve(undefined)
  }
  try {
    expect(
      await promptAndExtract(api, "reviewer", "soak test", {
        retries: 1,
        backoffMs: SHORT_TURN_TIMEOUT_MS,
      }),
    ).toBe("reply to: soak test")
  } finally {
    clock.mockRestore()
  }
  expect(api.prompts).toHaveLength(1)
  expect(waits).toBe(2)
  expect(interrupted).toEqual([])
})

test("unavailable cancellation cannot masquerade as successful timeout cleanup", async () => {
  const api = new Fake()
  await expect(finishRoleSession(api, "parent", "child")).rejects.toThrow(
    "host cancellation is unavailable",
  )
})

test("selected parent models preserve variants and refuse missing selection", async () => {
  const api = new Fake()
  api.get = async () => ({ id: "parent", directory: undefined, model: "openrouter/org/model#high" })
  expect(await selectedSessionModel(api, "parent")).toBe("openrouter/org/model#high")
  api.get = async () => ({ id: "parent", directory: undefined, model: undefined })
  await expect(selectedSessionModel(api, "parent")).rejects.toThrow("select a model")
})

test("role models read the main-chat selection only for inheriting roles and check each model once", async () => {
  const api = new Fake()
  let reads = 0
  api.get = () => {
    reads += 1
    return Promise.resolve({ id: "parent", directory: undefined, model: undefined })
  }
  const checked: string[] = []
  const available = (model: string) => {
    checked.push(model)
    return Promise.resolve(model !== "test/missing")
  }
  const roles = ["architect", "reviewer"] as const
  // Fully pinned roles never consult the invoking chat, so a missing selection cannot refuse them.
  const pinned = { architect: "test/a", reviewer: "test/a" }
  expect(
    await resolveRoleModels({ api, sessionId: "parent", roles, overrides: pinned, available }),
  ).toEqual(pinned)
  expect(reads).toBe(0)
  expect(checked).toEqual(["test/a"])
  await expect(
    resolveRoleModels({ api, sessionId: "parent", roles, overrides: {}, available }),
  ).rejects.toThrow("refused: select a model in the main chat")
  expect(reads).toBe(1)
  api.get = async () => ({ id: "parent", directory: undefined, model: "test/missing" })
  await expect(
    resolveRoleModels({
      api,
      sessionId: "parent",
      roles,
      overrides: { reviewer: "test/b" },
      available,
    }),
  ).rejects.toThrow(
    "refused: architect model test/missing is unavailable; select an available main-chat model or architect override",
  )
  await expect(
    resolveRoleModels({ api, sessionId: "parent", roles, overrides: {}, available }),
  ).rejects.toThrow(
    "refused: architect/reviewer model test/missing is unavailable; select an available main-chat model or architect/reviewer override",
  )
  // An unavailable configured override names its factory.toml entry, not the main-chat remedy.
  await expect(
    resolveRoleModels({
      api,
      sessionId: "parent",
      roles,
      overrides: { architect: "test/missing", reviewer: "test/a" },
      available,
    }),
  ).rejects.toThrow(
    'refused: factory.toml models.architect = "test/missing" is not an available model in this opencode',
  )
})

test("a malformed main-chat model is refused with the selection remedy, not a config error", async () => {
  const api = new Fake()
  api.get = async () => ({ id: "parent", directory: undefined, model: "bad provider/x" })
  const failure = await selectedSessionModel(api, "parent").then(
    () => undefined,
    (error: unknown) => error as Error,
  )
  expect(failure?.message.startsWith("refused:")).toBe(true)
  expect(failure?.message).toContain('"bad provider/x"')
})

test("finished children are stopped and retained, and interruption errors are not swallowed", async () => {
  const api = new Fake()
  const sessionApi: SessionApi = api
  const interrupted: string[] = []
  sessionApi.interrupt = ({ sessionID }) => {
    interrupted.push(sessionID)
    return Promise.resolve(undefined)
  }
  await finishRoleSession(api, "parent", "child")
  expect(interrupted).toEqual(["child"])
  sessionApi.interrupt = () => Promise.reject(new Error("cannot stop child"))
  await expect(finishRoleSession(api, "parent", "child")).rejects.toThrow("cannot stop child")
})

test("stamps the delivery on every prompt when one is given", async () => {
  const api = new Fake()
  await promptAndExtract(api, "s1", "do a thing", {
    retries: 1,
    backoffMs: 1,
    delivery: "queue",
  })
  expect(api.prompts[0]).toMatchObject({
    [SESSION_ID_FIELD]: "s1",
    text: "do a thing",
    delivery: "queue",
  })
})

test("the frame classifier names each sent frame and recovers its body exactly", async () => {
  const sent: string[] = []
  const record = (input: { text?: string }) => {
    sent.push(String(input.text))
    return Promise.resolve({})
  }
  const api = { prompt: record, synthetic: record } as unknown as SessionApi
  const body = "line one\n\nline two"
  await notifier(api, "main").report(body)
  await notifier(api, "main").notice(body)
  await roleMilestone(api, "main", body)
  expect(sent.map(framedKind)).toEqual(["report", "notice", "activity"])
  expect(sent.map(unframed)).toEqual([body, body, body])
  expect(framedKind(body)).toBeUndefined()
  expect(unframed(body)).toBe(body)
})

test("a milestone about one role session goes to the role parent a host names, every other one to the conversation", async () => {
  const sent: Record<string, unknown>[] = []
  const api = {
    modelGrammar: OPENCODE_MODEL_GRAMMAR,
    roleParent: (sessionId: string) => (sessionId === "main" && "anchor") || undefined,
    synthetic: (input: Record<string, unknown>) => {
      sent.push(input)
      return Promise.resolve()
    },
  } as unknown as SessionApi
  await roleMilestone(api, "main", "A role finished.", { [CHILD_SESSION_ID_KEY]: "child" })
  await roleMilestone(api, "main", "Task a: 2 gates passed.", { task: "a" })
  await roleMilestone(api, "other", "A role finished.", { [CHILD_SESSION_ID_KEY]: "child" })
  expect(sent.map((input) => input[SESSION_ID_FIELD])).toEqual(["anchor", "main", "other"])
})

test("a role milestone stays with the conversation on a host that names no role parent", async () => {
  const sent: Record<string, unknown>[] = []
  const api = {
    modelGrammar: OPENCODE_MODEL_GRAMMAR,
    synthetic: (input: Record<string, unknown>) => {
      sent.push(input)
      return Promise.resolve()
    },
  } as unknown as SessionApi
  await roleMilestone(api, "main", "A role finished.", { [CHILD_SESSION_ID_KEY]: "child" })
  expect(sent.map((input) => input[SESSION_ID_FIELD])).toEqual(["main"])
})

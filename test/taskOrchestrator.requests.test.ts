import { expect, test } from "bun:test"
import { SESSION_ID_FIELD } from "../src/externalKeys.ts"
import { executeTaskAction } from "../src/taskAction.ts"
import { driveTaskOrchestrator } from "../src/taskOrchestrator.ts"
import { COMPLETE, driver, fixture } from "./taskOrchestratorHarness.ts"

const OVERSIZED_INSTRUCTIONS = 4001

test.each([
  {},
  { action: "land" },
  { action: "advance", instructions: 1 },
  { action: "advance", [SESSION_ID_FIELD]: "some-other-task" },
  { action: "advance", instructions: "x".repeat(OVERSIZED_INSTRUCTIONS) },
])("invalid task requests fail closed: %j", async (input) => {
  let advances = 0
  const h = fixture(async (_text, id) => {
    await expect(executeTaskAction(id, input, new AbortController().signal)).rejects.toThrow(
      "refused:",
    )
    await executeTaskAction(id, { action: "advance" }, new AbortController().signal)
    return "done"
  })
  await driveTaskOrchestrator(
    h.task,
    driver(() => {
      advances += 1
      return Promise.resolve(COMPLETE)
    }),
  )
  expect(advances).toBe(1)
})

test("oversized task instructions are refused with their length and the remedy, never forwarded", async () => {
  let advances = 0
  const h = fixture(async (_text, id) => {
    await expect(
      executeTaskAction(
        id,
        { action: "advance", instructions: "x".repeat(OVERSIZED_INSTRUCTIONS) },
        new AbortController().signal,
      ),
    ).rejects.toThrow(
      `refused: task instructions must be a string of at most 4000 characters (received ${OVERSIZED_INSTRUCTIONS}); the host already forwards the complete failure history`,
    )
    await executeTaskAction(id, { action: "advance" }, new AbortController().signal)
    return "done"
  })
  await driveTaskOrchestrator(
    h.task,
    driver(() => {
      advances += 1
      return Promise.resolve(COMPLETE)
    }),
  )
  expect(advances).toBe(1)
})

test("claiming success without invoking task tools never causes main-chat fallback execution", async () => {
  let advances = 0
  const h = fixture(() => "Everything is done.")
  await expect(
    driveTaskOrchestrator(
      h.task,
      driver(() => {
        advances += 1
        return Promise.resolve(COMPLETE)
      }),
    ),
  ).rejects.toThrow("before its task reached a verified terminal state")
  expect(h.prompts).toHaveLength(2)
  expect(advances).toBe(0)
  expect(h.interrupted).toEqual(["orchestrator"])
})

test("the coordinator can recover from ending early, but only by completing its tool workflow", async () => {
  const h = fixture(async (text, id) => {
    if (text.startsWith("Your task is still")) {
      await executeTaskAction(id, { action: "advance" }, new AbortController().signal)
    }
    return "report"
  })
  expect((await driveTaskOrchestrator(h.task, driver())).outcome.ok).toBe(true)
  expect(h.prompts).toHaveLength(2)
})

test.each([
  ["direct", 'Call task with action="advance"', "makina_task"],
  ["code-mode", 'Call makina_task with action="advance"', "tools.makina."],
] as const)(
  "a %s host's task coordinator is told to call the task tool by its name on that host",
  async (toolCalling, call, otherHostName) => {
    const h = fixture(async (_text, id) => {
      const result = await executeTaskAction(
        id,
        { action: "advance", instructions: "Prove the approved task." },
        new AbortController().signal,
      )
      return `Task report: ${result.evidence}`
    })
    await driveTaskOrchestrator({ ...h.task, toolCalling }, driver())
    const prompt = h.prompts[0]?.text ?? ""
    expect(prompt).toContain(call)
    expect(prompt).not.toContain(otherHostName)
  },
)

test("a call re-issued while the first still runs joins that action and runs no second stage", async () => {
  let advances = 0
  const answers: unknown[] = []
  const { promise: released, resolve: release } = Promise.withResolvers<void>()
  const h = fixture(async (_text, id) => {
    // The client gave up on the first call, so nothing reads it; the host keeps running it.
    const abandoned = executeTaskAction(id, { action: "advance" }, new AbortController().signal)
    const reissued = executeTaskAction(id, { action: "advance" }, new AbortController().signal)
    release()
    answers.push(...(await Promise.allSettled([abandoned, reissued])))
    return "Task report"
  })
  const result = await driveTaskOrchestrator(
    h.task,
    driver(async () => {
      advances += 1
      await released
      return COMPLETE
    }),
  )
  expect(result.outcome.ok).toBe(true)
  expect(advances).toBe(1)
  const fulfilled = { status: "fulfilled", value: COMPLETE }
  expect(answers).toEqual([fulfilled, fulfilled])
})

test("a re-issued call whose joined action failed runs its own request afresh", async () => {
  let advances = 0
  const h = fixture(async (_text, id) => {
    const abandoned = executeTaskAction(id, { action: "advance" }, new AbortController().signal)
    const reissued = executeTaskAction(id, { action: "advance" }, new AbortController().signal)
    await expect(abandoned).rejects.toThrow("stage lost")
    return `Task report: ${(await reissued).evidence}`
  })
  const result = await driveTaskOrchestrator(
    h.task,
    driver(() => {
      advances += 1
      if (advances === 1) {
        return Promise.reject(new Error("stage lost"))
      }
      return Promise.resolve(COMPLETE)
    }),
  )
  expect(result.outcome.ok).toBe(true)
  expect(advances).toBe(2)
})

test("a re-issued call stops waiting when its own call is cancelled, leaving the action running", async () => {
  const { promise: released, resolve: release } = Promise.withResolvers<void>()
  const h = fixture(async (_text, id) => {
    const running = executeTaskAction(id, { action: "advance" }, new AbortController().signal)
    const cancel = new AbortController()
    const reissued = executeTaskAction(id, { action: "advance" }, cancel.signal)
    cancel.abort(new Error("client cancelled"))
    await expect(reissued).rejects.toThrow("client cancelled")
    release()
    return `Task report: ${(await running).evidence}`
  })
  const result = await driveTaskOrchestrator(
    h.task,
    driver(async () => {
      await released
      return COMPLETE
    }),
  )
  expect(result.outcome.ok).toBe(true)
})

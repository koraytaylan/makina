import { expect, test } from "bun:test"
import { executeTaskAction } from "../src/taskAction.ts"
import { driveTaskOrchestrator, TaskOrchestratorFailure } from "../src/taskOrchestrator.ts"
import {
  COMPLETE,
  driver,
  failCoordinatorDuringAction,
  fixture,
  rejectCoordinatorInterrupt,
} from "./taskOrchestratorHarness.ts"

test("orchestrator failure cancels and settles in-flight host work before releasing its binding", async () => {
  const { h, state, work } = failCoordinatorDuringAction(() =>
    Promise.reject(new Error("advance cancelled")),
  )
  const failure = await driveTaskOrchestrator(h.task, work).then(
    () => undefined,
    (error: unknown) => error,
  )
  expect(failure).toBeInstanceOf(TaskOrchestratorFailure)
  expect(String(failure)).toContain("orchestrator observation failed")
  expect(state.stopped).toBe(true)
  await expect(state.action ?? Promise.resolve()).rejects.toThrow("advance cancelled")
  expect(h.interrupted).toEqual(["orchestrator"])
  await expect(
    executeTaskAction(h.task.id, { action: "advance" }, new AbortController().signal),
  ).rejects.toThrow("not an active task orchestrator")
})

test("a terminal outcome an in-flight action records after the coordinator fails is adopted", async () => {
  const { h, state, work } = failCoordinatorDuringAction(() =>
    Promise.resolve({
      stage: "failed",
      done: true,
      evidence: "recorded failure",
      outcome: { ok: false, detail: "recorded failure" },
    }),
  )
  const result = await driveTaskOrchestrator(h.task, work)
  expect(result.outcome).toEqual({ ok: false, detail: "recorded failure" })
  expect(result.summary).toStartWith("Orchestrator summary unavailable: ")
  expect(result.summary).toContain("orchestrator observation failed")
  expect(result).not.toHaveProperty("cleanupError")
  expect(state.stopped).toBe(true)
  expect((await state.action)?.stage).toBe("failed")
  expect(h.interrupted).toEqual(["orchestrator"])
  await expect(
    executeTaskAction(h.task.id, { action: "advance" }, new AbortController().signal),
  ).rejects.toThrow("not an active task orchestrator")
})

test("a late terminal outcome keeps an unconfirmed coordinator finish as its cleanup error", async () => {
  const { h, work } = failCoordinatorDuringAction(() => Promise.resolve(COMPLETE))
  rejectCoordinatorInterrupt(h)
  const result = await driveTaskOrchestrator(h.task, work)
  expect(result.outcome).toEqual(COMPLETE.outcome)
  expect(result.summary).toContain("orchestrator observation failed")
  expect(String(result.cleanupError)).toContain("host interrupt rejected")
})

test("an unconfirmed coordinator finish keeps the verified outcome and releases the binding", async () => {
  const h = fixture(async (_text, id) => {
    await executeTaskAction(id, { action: "advance" }, new AbortController().signal)
    return "Task done."
  })
  rejectCoordinatorInterrupt(h)
  const result = await driveTaskOrchestrator(h.task, driver())
  expect(result.outcome).toEqual(COMPLETE.outcome)
  expect(result.summary).toBe("Task done.")
  expect(String(result.cleanupError)).toContain("cannot confirm interruption")
  expect(String(result.cleanupError)).toContain("host interrupt rejected")
  expect(h.interrupted).toEqual(["orchestrator"])
  await expect(
    executeTaskAction(h.task.id, { action: "advance" }, new AbortController().signal),
  ).rejects.toThrow("not an active task orchestrator")
})

test("a confirmed coordinator finish reports no cleanup failure", async () => {
  const h = fixture(async (_text, id) => {
    await executeTaskAction(id, { action: "advance" }, new AbortController().signal)
    return "Task done."
  })
  expect(await driveTaskOrchestrator(h.task, driver())).not.toHaveProperty("cleanupError")
})

test("a driver failure after a confirmed finish carries the driver error as its cause and message", async () => {
  const h = fixture(() => Promise.resolve("ended early"))
  const failure = await driveTaskOrchestrator(h.task, driver()).then(
    () => undefined,
    (error: unknown) => error,
  )
  expect(failure).toBeInstanceOf(TaskOrchestratorFailure)
  const { cause, cleanupError, coordinatorFinished, message } = failure as TaskOrchestratorFailure
  expect(coordinatorFinished).toBe(true)
  expect(cleanupError).toBeUndefined()
  expect(cause).toBeInstanceOf(Error)
  expect(message).toBe((cause as Error).message)
  expect(message).toContain("orchestrator ended before its task reached")
  expect(h.interrupted).toEqual(["orchestrator"])
})

test("a driver failure and an unconfirmed finish are both reported, the driver failure first", async () => {
  const h = fixture(() => Promise.resolve("ended early"))
  rejectCoordinatorInterrupt(h)
  const failure = await driveTaskOrchestrator(h.task, driver()).then(
    () => undefined,
    (error: unknown) => error,
  )
  expect(failure).toBeInstanceOf(TaskOrchestratorFailure)
  const { cause, cleanupError, coordinatorFinished, message } = failure as TaskOrchestratorFailure
  expect(coordinatorFinished).toBe(false)
  expect(String(cause)).toContain("orchestrator ended before its task reached")
  expect(String(cleanupError)).toContain("host interrupt rejected")
  expect(message.startsWith(`${(cause as Error).message}\n`)).toBe(true)
  expect(message).toContain("Task orchestrator cleanup also failed: cannot confirm interruption")
  await expect(
    executeTaskAction(h.task.id, { action: "advance" }, new AbortController().signal),
  ).rejects.toThrow("not an active task orchestrator")
})

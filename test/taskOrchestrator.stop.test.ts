import { expect, test } from "bun:test"
import { takeActivityWarnings } from "../src/sessionActivity.ts"
import { executeTaskAction } from "../src/taskAction.ts"
import { driveTaskOrchestrator } from "../src/taskOrchestrator.ts"
import { finishTaskOrchestrator, orchestratorStage } from "../src/taskOrchestratorReport.ts"
import type { TaskProgress } from "../src/taskOrchestratorTypes.ts"
import { scratchDirectories } from "./execution.ts"
import {
  COMPLETE,
  driver,
  fixture,
  repository,
  SHORT_SUMMARY_GRACE_MS,
} from "./taskOrchestratorHarness.ts"
import { within } from "./timing.ts"

const scratchDirectory = scratchDirectories("makina-task-orchestrator-")

test("title updates remain readable for live task bindings created before the numbered-title reload", async () => {
  const worktree = await repository(scratchDirectory)
  const h = fixture(async (_text, id) => {
    if (id === "architect") {
      return "advice"
    }
    await executeTaskAction(id, { action: "architect" }, new AbortController().signal)
    await executeTaskAction(id, { action: "advance" }, new AbortController().signal)
    return "done"
  }, worktree)
  h.task.file = undefined
  await orchestratorStage(h.task, "develop")
  await driveTaskOrchestrator(h.task, driver())
  expect(h.titles[0]?.title).toBe("Task orchestrator: add-result — develop · test/main#high")
  expect(h.created[0]?.title).toBe("Architect: add-result · test/architect")
})

test("title and nested delivery diagnostics reach the main coordinator", async () => {
  const h = fixture(() => "unused")
  h.api.update = () => Promise.reject(new Error("title unavailable"))
  await finishTaskOrchestrator(h.task, { ok: false, detail: "gates failed" }, "Failed proof.")
  expect(takeActivityWarnings(h.api, "main")).toEqual(["title unavailable"])
  expect(h.notices.at(-1)?.description).toContain("gates failed")
})

test("a run stop on the coordinator's turn signal cancels its in-flight action", async () => {
  const run = new AbortController()
  let action: Promise<TaskProgress> | undefined
  let cancelled = false
  const h = fixture(() => "unused")
  h.task.turns = { ...h.task.turns, signal: run.signal }
  h.api.prompt = ({ sessionID }) => {
    // The host's tool-call signal never aborts: only the run signal can stop this action.
    action = executeTaskAction(sessionID, { action: "advance" }, new AbortController().signal)
    action.catch(() => undefined)
    run.abort(new Error("stop requested from the dashboard"))
    return Promise.resolve({})
  }
  const work = driver(
    (_instructions, signal) =>
      new Promise((_resolve, reject) => {
        signal.addEventListener(
          "abort",
          () => {
            cancelled = true
            reject(signal.reason)
          },
          { once: true },
        )
      }),
  )
  await expect(driveTaskOrchestrator(h.task, work)).rejects.toThrow()
  expect(cancelled).toBe(true)
  await expect(action).rejects.toThrow("stop requested from the dashboard")
})

test("an action is refused before admission once the coordinator's run signal is aborted", async () => {
  const run = new AbortController()
  let advances = 0
  const h = fixture(async (_text, id) => {
    run.abort(new Error("stop requested from the dashboard"))
    await expect(
      executeTaskAction(id, { action: "advance" }, new AbortController().signal),
    ).rejects.toThrow("stop requested from the dashboard")
    return "stopped"
  })
  h.task.turns = { ...h.task.turns, signal: run.signal }
  await expect(
    driveTaskOrchestrator(
      h.task,
      driver(() => {
        advances += 1
        return Promise.resolve(COMPLETE)
      }),
    ),
  ).rejects.toThrow()
  expect(advances).toBe(0)
})

test("a stopped task reports a resumable stopped stage, never a failure", async () => {
  const h = fixture(() => "unused")
  await finishTaskOrchestrator(
    h.task,
    { ok: false, stopped: true, detail: "stopped at gate: stop requested from the dashboard" },
    "Interrupted by the run stop.",
  )
  expect(h.titles.at(-1)?.title).toBe(
    "Task orchestrator: 0101-add-result — stopped · test/main#high",
  )
  expect(h.notices.at(-1)?.description).toStartWith(
    "Task add-result stopped: stopped at gate: stop requested from the dashboard",
  )
})

test("a coordinator turn that outlives a verified terminal outcome is interrupted and the outcome adopted", async () => {
  const hung = Promise.withResolvers<void>()
  const h = fixture(() => "unused")
  h.task.summaryGraceMs = SHORT_SUMMARY_GRACE_MS
  h.api.wait = ({ sessionID }, options) => {
    if (sessionID !== h.task.id) {
      return Promise.resolve()
    }
    return new Promise<void>((_resolve, reject) => {
      options?.signal?.addEventListener("abort", () => reject(options.signal?.reason), {
        once: true,
      })
    })
  }
  h.api.prompt = ({ sessionID, id }) => {
    // The model finishes the task, then never ends its turn.
    executeTaskAction(sessionID, { action: "advance" }, new AbortController().signal).then(
      () => hung.resolve(),
      () => hung.resolve(),
    )
    return Promise.resolve({ id })
  }
  const result = await within(driveTaskOrchestrator(h.task, driver()), "the coordinator drive")
  await hung.promise
  expect(result.outcome).toEqual(COMPLETE.outcome)
  expect(result.summary).toContain("Orchestrator summary unavailable")
  expect(h.interrupted).toContain(h.task.id)
})

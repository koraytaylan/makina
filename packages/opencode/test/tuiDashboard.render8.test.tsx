import { afterEach, expect, mock, spyOn, test } from "bun:test"
import { saveCheckpoint, taskState } from "@makina/core/checkpoint.ts"
import { acquireLock } from "@makina/core/checkpointLock.ts"
import { type LiveTaskRetryOutcome, registerLiveTaskRetry } from "@makina/core/liveTaskRetry.ts"
import { forEachSequentially } from "@makina/core/sequential.ts"
import { MAX_RETRIES_PER_FAILURE, recordRetry } from "@makina/core/taskRetryHistory.ts"
import { baseCheckpoint } from "@makina/core/test/checkpointFixtures.ts"
import { READABLE_TOAST_DURATION_MS } from "../src/tuiCommand.ts"
import {
  disposeDashboardHarness,
  fixture,
  packet,
  renderDashboard,
  root,
  SLUG,
  waitFrame,
} from "./tuiDashboardHarness.tsx"
import { recordingRunServices, servePlans, settle, settleUntil } from "./tuiDashboardHelpers1.tsx"

afterEach(disposeDashboardHarness)

/** The live run retry module, whose retry the cancelled confirmation must never reach. */
const liveTaskRetryModule = await import("@makina/core/liveTaskRetry.ts")

const cleanups: (() => void | Promise<void>)[] = []

afterEach(() =>
  forEachSequentially(cleanups.splice(0).reverse(), async (cleanup) => {
    await cleanup()
  }),
)

/** Registers a live run's retry answering `outcome` for the fixture plan; returns what it was asked. */
async function liveRun(outcome: LiveTaskRetryOutcome): Promise<string[]> {
  const asked: string[] = []
  cleanups.push(
    await registerLiveTaskRetry(root, SLUG, (taskId) => {
      asked.push(taskId)
      return Promise.resolve(outcome)
    }),
  )
  return asked
}

/** Selects the fixture plan's first task row: expand the plan, its tasks branch and its group. */
async function selectFirstTask(harness: Awaited<ReturnType<typeof renderDashboard>>) {
  harness.run("tree.expand.right")
  harness.run("plan.next") // Timeline.
  harness.run("plan.next") // Tasks root.
  harness.run("tree.expand.right")
  harness.run("plan.next") // No workstream.
  harness.run("tree.expand.right")
  harness.run("plan.next") // First task.
  await waitFrame("✗ failed")
}

test("a dependency-blocked plan is refused on run with each blocker and shows a blocked suffix", async () => {
  await fixture([packet("a", "Ash")])
  const blockers = ["0000-gone: no plan directory at docs/plans/0000-gone", "0002-later is 'todo'"]
  await servePlans((plans) => plans.map((plan) => ({ ...plan, dependencyBlockers: blockers })))
  const harness = await renderDashboard()
  const frame = await waitFrame(["Blocked:", `${SLUG} · blocked`])
  expect(frame).toContain(blockers[0])
  const services = recordingRunServices(harness)
  harness.run("run")
  await settle()
  expect(services.created).not.toHaveBeenCalled()
  expect(services.sent).toEqual([])
  expect(services.toasts).toEqual([
    expect.objectContaining({
      title: "Blocked by dependencies",
      message: `${SLUG} cannot start yet: ${blockers.join("; ")}`,
      variant: "info",
      duration: READABLE_TOAST_DURATION_MS,
    }),
  ])
})

test("the retry-task key is enabled only on a selected failed task", async () => {
  await fixture([packet("a", "Ash", "failed"), packet("b", "Birch", "todo")])
  const harness = await renderDashboard()
  expect(harness.enabled("retry-task")).toBe(false)
  await selectFirstTask(harness)
  expect(harness.enabled("retry-task")).toBe(true)
})

test("the retry-task key is disabled when the selected failed task spent its retry budget", async () => {
  await fixture([packet("a", "Ash", "failed")])
  const checkpoint = baseCheckpoint(root, { slug: SLUG })
  const task = taskState(checkpoint, "a")
  task.stage = "failed"
  task.failureReason = "same gate failure"
  for (let attempt = 0; attempt < MAX_RETRIES_PER_FAILURE; attempt += 1) {
    recordRetry(task)
  }
  await saveCheckpoint(root, checkpoint)
  const harness = await renderDashboard()
  await selectFirstTask(harness)
  expect(harness.enabled("retry-task")).toBe(false)
})

test("a confirmed retry on a failed task asks its live run first and toasts the outcome", async () => {
  await fixture([packet("a", "Ash", "failed")])
  const asked = await liveRun("retried")
  const harness = await renderDashboard()
  const services = recordingRunServices(harness)
  Object.assign(harness.context.ui, { dialog: { confirm: () => Promise.resolve(true) } })
  await selectFirstTask(harness)
  harness.run("retry-task")
  await settleUntil(() => services.toasts.length > 0)
  expect(asked).toEqual(["a"])
  expect(services.toasts).toEqual([
    expect.objectContaining({
      title: "Task retry requested",
      message: `Retrying a of ${SLUG} in its live run with a fresh budget.`,
      variant: "success",
      duration: READABLE_TOAST_DURATION_MS,
    }),
  ])
  expect(services.sent).toEqual([])
})

test("a retry its live run refuses toasts that refusal and resumes nothing", async () => {
  await fixture([packet("a", "Ash", "failed")])
  await liveRun({ refused: "refused: the host left the checkout as it found it" })
  const harness = await renderDashboard()
  const services = recordingRunServices(harness)
  Object.assign(harness.context.ui, { dialog: { confirm: () => Promise.resolve(true) } })
  await selectFirstTask(harness)
  harness.run("retry-task")
  await settleUntil(() => services.toasts.length > 0 || services.sent.length > 0)
  expect(services.toasts).toEqual([
    expect.objectContaining({
      title: "Could not retry task",
      message: `Task a of ${SLUG} was not retried: the host left the checkout as it found it`,
      variant: "error",
      duration: READABLE_TOAST_DURATION_MS,
    }),
  ])
  expect(services.sent).toEqual([])
})

test("a cancelled retry confirmation runs nothing", async () => {
  await fixture([packet("a", "Ash", "failed")])
  const asked = await liveRun("retried")
  const harness = await renderDashboard()
  const services = recordingRunServices(harness)
  const answer = Promise.withResolvers<boolean>()
  const confirm = mock(() => answer.promise)
  Object.assign(harness.context.ui, { dialog: { confirm } })
  const retry = spyOn(liveTaskRetryModule, "retryLiveTask")
  await selectFirstTask(harness)
  harness.run("retry-task")
  expect(confirm).toHaveBeenCalledTimes(1)
  answer.resolve(false)
  // A confirmed retry asks the live run the moment its confirmation settles; a cancelled one never does.
  await answer.promise
  expect(retry).not.toHaveBeenCalled()
  expect(asked).toEqual([])
  expect(services.toasts).toEqual([])
  expect(services.sent).toEqual([])
})

test("a failed task with no live run sends the selected retry to the run session for a fresh check", async () => {
  await fixture([packet("a", "Ash", "failed")])
  const harness = await renderDashboard()
  const services = recordingRunServices(harness)
  Object.assign(harness.context.ui, { dialog: { confirm: () => Promise.resolve(true) } })
  await selectFirstTask(harness)
  harness.run("retry-task")
  await settleUntil(() => services.sent.length > 0)
  expect(services.sent).toEqual([
    expect.objectContaining({ name: "makina-retry-task", text: `${SLUG} a` }),
  ])
})

test("a live run that can no longer take a task back is refused", async () => {
  await fixture([packet("a", "Ash", "failed")])
  const asked = await liveRun("not-live")
  const harness = await renderDashboard()
  const services = recordingRunServices(harness)
  Object.assign(harness.context.ui, { dialog: { confirm: () => Promise.resolve(true) } })
  const release = await acquireLock(root, SLUG)
  try {
    await selectFirstTask(harness)
    harness.run("retry-task")
    await settleUntil(() => services.toasts.length > 0)
    expect(asked).toEqual(["a"])
    expect(services.toasts).toEqual([
      expect.objectContaining({
        title: "Could not retry task",
        message: `The run of ${SLUG} is stopping or past its task stage; retry a once it has ended.`,
        variant: "error",
        duration: READABLE_TOAST_DURATION_MS,
      }),
    ])
    expect(services.sent).toEqual([])
  } finally {
    await release()
  }
})

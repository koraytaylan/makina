import { afterEach, expect, mock, test } from "bun:test"
import { saveCheckpoint, taskState } from "@makina/core/checkpoint.ts"
import { acquireLock } from "@makina/core/checkpointLock.ts"
import { RETRY_TASK_COMMAND_NAME } from "@makina/core/commandText.ts"
import { SESSION_ID_FIELD } from "@makina/core/externalKeys.ts"
import { registerLiveTaskRetry, retryLiveTask } from "@makina/core/liveTaskRetry.ts"
import { MAX_RETRIES_PER_FAILURE, recordRetry } from "@makina/core/taskRetryHistory.ts"
import { requestTaskRetry } from "@makina/core/taskRetryRequest.ts"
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

test("a confirmed retry reaches the server's live task pool with no pool in the dashboard", async () => {
  await fixture([packet("a", "Ash", "failed")])
  await saveCheckpoint(root, baseCheckpoint(root, { slug: SLUG, phase: "running" }))
  const release = await acquireLock(root, SLUG)
  try {
    const harness = await renderDashboard()
    const services = recordingRunServices(harness)
    Object.assign(harness.context.data.session, {
      get: (id: string) => {
        if (id === "dashboard") {
          return { location: { directory: root } }
        }
      },
    })
    Object.assign(harness.context.ui, { dialog: { confirm: () => Promise.resolve(true) } })
    const retried: string[] = []
    const notices: string[] = []
    const command = mock<typeof harness.context.client.session.command>(async ({ name, text }) => {
      const [slug, task] = text.split(" ")
      if (name !== RETRY_TASK_COMMAND_NAME || slug !== SLUG || task === undefined) {
        throw new Error(`Unexpected host command ${name} ${text}`)
      }
      // Only the command handler has the pool. The TUI can see the live lock it holds.
      const unregister = await registerLiveTaskRetry(root, slug, (id) => {
        retried.push(id)
        return Promise.resolve("retried")
      })
      try {
        notices.push((await requestTaskRetry(root, slug, task)).text)
      } finally {
        unregister()
      }
      return undefined as never
    })
    Object.assign(harness.context.client.session, { command })
    await selectFirstTask(harness)
    expect(await retryLiveTask(root, SLUG, "a")).toBe("not-live")
    harness.run("retry-task")
    await settleUntil(() => services.toasts.length > 0)
    expect(retried).toEqual(["a"])
    expect(notices).toEqual([`Retrying a of ${SLUG} in its live run with a fresh budget.`])
    expect(services.created).not.toHaveBeenCalled()
    expect(command.mock.calls[0]?.[0]).toEqual({
      [SESSION_ID_FIELD]: "dashboard",
      name: RETRY_TASK_COMMAND_NAME,
      text: `${SLUG} a`,
      delivery: "steer",
    })
    expect(services.toasts[0]?.message).toContain(`Sent /${RETRY_TASK_COMMAND_NAME} ${SLUG} a`)
    harness.run("retry-task")
    await settleUntil(() => services.toasts.length === 2)
    expect(command).toHaveBeenCalledTimes(1)
    expect(services.toasts[1]?.message).toContain("already")
  } finally {
    await release()
  }
})

test("a cancelled retry confirmation runs nothing", async () => {
  await fixture([packet("a", "Ash", "failed")])
  const harness = await renderDashboard()
  const services = recordingRunServices(harness)
  const answer = Promise.withResolvers<boolean>()
  const confirm = mock(() => answer.promise)
  Object.assign(harness.context.ui, { dialog: { confirm } })
  await selectFirstTask(harness)
  harness.run("retry-task")
  expect(confirm).toHaveBeenCalledTimes(1)
  answer.resolve(false)
  await settle()
  expect(services.created).not.toHaveBeenCalled()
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
    expect.objectContaining({ name: RETRY_TASK_COMMAND_NAME, text: `${SLUG} a` }),
  ])
})

/**
 * A press on an action line of the run panel: its confirmation first (one choice a confirm dialog, two a
 * select), then the command sent to the panel's session as if typed there, a toast that says so, and one
 * press at a time for each action until the panel no longer shows it. `plans` opens the dashboard.
 */

import { expect, setSystemTime, spyOn, test } from "bun:test"
import { SESSION_ID_FIELD } from "@makina/core/externalKeys.ts"
import { ITEM_TRACKER_FLAG, RUN_ADMISSION_GRACE_MS } from "@makina/core/nowAction.ts"
import { DESTINATION, NOW } from "@makina/core/test/nowViewFixture.ts"
import { pollUntil } from "@makina/core/test/timing.ts"
import {
  DASHBOARD_FOCUS_ROOT_STORAGE_KEY,
  DASHBOARD_FOCUS_STORAGE_KEY,
} from "../src/tuiDashboardFocus.ts"
import {
  actionPanelFixture,
  inputsOf,
  operationStops,
  PANEL_SESSION,
  SETTLE,
  stops,
} from "./tuiNowPanelActionFixture.ts"
import { actionHost } from "./tuiSidebarFixture.ts"

const modeControl = await import("@makina/core/modeControl.ts")

/** Milliseconds a press is given to send something, when the test expects it not to. */
const QUIET_MS = 60
const { frame: waitForFrame, press, renderPanel } = actionPanelFixture()

test("a press on resume asks its question, sends the command to the panel's session as typed there, and says so", async () => {
  const host = actionHost("repo")
  await renderPanel(host, "a failed run")
  await press("▸ resume")
  expect(await pollUntil(() => host.sent.length > 0, SETTLE)).toBe(true)
  expect(host.confirms).toEqual([
    {
      title: "Resume implementing 0001-a?",
      message: "Sends /makina-implement 0001-a to this session.",
      label: { confirm: "Resume it ✓", cancel: "Cancel" },
    },
  ])
  expect(host.sent).toEqual([
    {
      [SESSION_ID_FIELD]: PANEL_SESSION,
      name: "makina-implement",
      text: "0001-a",
      delivery: "steer",
    },
  ])
  expect(host.toasts).toEqual([
    {
      title: "Resume it",
      message: "Sent /makina-implement 0001-a; its reply arrives in the conversation.",
      variant: "info",
      duration: expect.any(Number),
    },
  ])
})

test("a running session queues the confirmed item's tracker with its key", async () => {
  const host = actionHost("repo", { running: true })
  await renderPanel(host, "an interrupted item")
  await press("▸ continue")
  expect(await pollUntil(() => host.sent.length > 0, SETTLE)).toBe(true)
  expect(host.toasts[0]?.message).toContain("Queued /makina-implement")
  expect(host.confirms[0]?.title).toContain(DESTINATION.location)
  expect(host.sent[0]).toMatchObject({
    delivery: "queue",
    text: `${ITEM_TRACKER_FLAG} ${DESTINATION.tracker} 1`,
  })
})

test("the retry line is the typed command and sends it for the task", async () => {
  const host = actionHost("repo")
  await renderPanel(host, "a failed run")
  const frame = await waitForFrame(["▸ retry 02  /makina-retry-task 0001-a t2"])
  expect(frame).not.toContain("press t")
  await press("▸ retry 02")
  expect(await pollUntil(() => host.sent.length > 0, SETTLE)).toBe(true)
  expect(host.confirms[0]?.title).toBe(
    "Retry t2 of 0001-a? The command checks this task's retry budget. A live run queues only this task. Otherwise the plan resumes and any eligible failed task can retry (1 currently failed).",
  )
  expect(host.sent[0]).toMatchObject({ name: "makina-retry-task", text: "0001-a t2" })
})

test("a confirmed stop bypasses the running session queue and writes the dashboard marker", async () => {
  const host = actionHost("repo", { running: true })
  const stop = spyOn(stops, "requestStop").mockResolvedValue(undefined)
  await renderPanel(host, "an implementing run")
  const frame = await waitForFrame(["▸ stop  /makina-stop-plan 0001-a", "tasks landed"])
  expect(frame.indexOf("tasks landed")).toBeLessThan(frame.indexOf("▸ stop"))
  expect(frame.indexOf("▸ stop")).toBeLessThan(frame.indexOf("WORKING"))
  await press("▸ stop")
  expect(await pollUntil(() => host.toasts.length > 0, SETTLE)).toBe(true)
  expect(host.confirms[0]?.label).toEqual({ confirm: "Stop it ✓", cancel: "Cancel" })
  expect(host.toasts[0]?.title).toBe("Stop requested")
  expect(stop).toHaveBeenCalledWith("repo", "0001-a", "dashboard")
  expect(host.sent).toEqual([])
})

test("a confirmed stop of the watch writes its marker at once and sends nothing to the session", async () => {
  const host = actionHost("repo", { running: true })
  const stop = spyOn(modeControl, "requestWatchStop").mockResolvedValue(undefined)
  await renderPanel(host, "nothing running with a watch")
  await press("▸ stop the watch")
  expect(await pollUntil(() => host.toasts.length > 0, SETTLE)).toBe(true)
  expect(stop).toHaveBeenCalledWith("repo")
  expect(host.toasts[0]?.title).toBe("Stop requested")
  expect(host.sent).toEqual([])
})

test("a confirmed dismissal removes the notice without sending anything to the session", async () => {
  const host = actionHost("repo")
  const dismissed = spyOn(operationStops, "dismissOperation").mockResolvedValue("Planning")
  await renderPanel(host, "a failed planning")
  await press("dismiss")
  expect(await pollUntil(() => dismissed.mock.calls.length > 0, SETTLE)).toBe(true)
  expect(dismissed).toHaveBeenCalledWith("repo", "planning-1")
  expect(host.confirms[0]?.message).toBe("Removes this notice from the panel.")
  expect(host.sent).toEqual([])
  expect(host.toasts).toEqual([])
})

test("a cancelled or dismissed confirmation sends nothing and says so", async () => {
  const host = actionHost("repo", { confirm: false })
  await renderPanel(host, "a failed run")
  await press("▸ resume")
  expect(await pollUntil(() => host.toasts.length > 0, SETTLE)).toBe(true)
  host.answers.confirm = undefined
  await press("▸ resume")
  expect(await pollUntil(() => host.toasts.length > 1, SETTLE)).toBe(true)
  expect(host.sent).toEqual([])
  expect(host.toasts.map((toast) => [toast.message, toast.variant])).toEqual([
    ["resume cancelled; nothing changed.", "info"],
    ["resume cancelled; nothing changed.", "info"],
  ])
})

test("an approval that may start offers two choices, and each sends its own arguments", async () => {
  const host = actionHost("repo", { pick: "Approve and start ✓" })
  await renderPanel(host, "an approval that waits")
  await press("▸ approve")
  expect(await pollUntil(() => host.sent.length > 0, SETTLE)).toBe(true)
  expect(host.confirms).toEqual([])
  expect(host.selects[0]?.title).toBe(
    "Approve plans/usage and squash-merge it into the configured base branch?",
  )
  const titles = host.selects[0]?.options.map((option) => option.title)
  expect(titles).toEqual(["Approve and start ✓", "Approve only", "Cancel"])
  expect(host.sent).toEqual([
    {
      [SESSION_ID_FIELD]: PANEL_SESSION,
      name: "makina-approve",
      text: "plans/usage --start",
      delivery: "steer",
    },
  ])
  expect(host.toasts[0]).toMatchObject({
    title: "Approve and start",
    message: "Sent /makina-approve plans/usage --start; its reply arrives in the conversation.",
  })
})

test("approving only sends the target alone, and the cancel choice or a dismissal sends nothing", async () => {
  const host = actionHost("repo", { pick: "Approve only" })
  await renderPanel(host, "an approval that waits")
  await press("▸ approve")
  expect(await pollUntil(() => host.sent.length > 0, SETTLE)).toBe(true)
  expect(host.sent[0]).toMatchObject({ name: "makina-approve", text: "plans/usage" })
  host.answers.pick = "Cancel"
  setSystemTime(new Date(NOW + RUN_ADMISSION_GRACE_MS + 1))
  await press("▸ approve")
  expect(await pollUntil(() => host.toasts.length > 1, SETTLE)).toBe(true)
  host.answers.pick = undefined
  await press("▸ approve")
  expect(await pollUntil(() => host.toasts.length > 2, SETTLE)).toBe(true)
  expect(host.sent).toHaveLength(1)
  expect(host.toasts.slice(1).map((toast) => toast.message)).toEqual([
    "approve cancelled; nothing changed.",
    "approve cancelled; nothing changed.",
  ])
})

test.each([true, false])("resume waits for grace and idle (queued %s)", async (running) => {
  const host = actionHost("repo", { running })
  await renderPanel(host, "a failed run")
  await press("▸ resume")
  expect(await pollUntil(() => host.sent.length > 0, SETTLE)).toBe(true)
  const afterGrace = new Date(NOW + RUN_ADMISSION_GRACE_MS + 1)
  if (running) {
    setSystemTime(afterGrace)
  }
  await press("▸ resume")
  expect(await pollUntil(() => host.toasts.length > 1, SETTLE)).toBe(true)
  await Bun.sleep(QUIET_MS)
  expect(host.sent).toHaveLength(1)
  expect(host.confirms).toHaveLength(1)
  expect(host.toasts[1]).toMatchObject({
    message: "resume was already sent; the panel updates when it takes effect.",
    variant: "info",
  })
  host.answers.running = false
  setSystemTime(afterGrace)
  await press("▸ resume")
  expect(await pollUntil(() => host.sent.length > 1, SETTLE)).toBe(true)
})

test("the hold ends when the next poll no longer shows the action, so a later press sends again", async () => {
  const host = actionHost("repo")
  const { poll, served } = await renderPanel(host, "a failed run")
  await press("▸ resume")
  expect(await pollUntil(() => host.sent.length > 0, SETTLE)).toBe(true)
  served.mockResolvedValue(inputsOf("nothing running"))
  poll.run()
  await waitForFrame("Nothing is running.")
  served.mockResolvedValue(inputsOf("a failed run"))
  poll.run()
  await press("▸ resume")
  expect(await pollUntil(() => host.sent.length > 1, SETTLE)).toBe(true)
})

test("a send that fails says why and releases the press at once", async () => {
  const host = actionHost("repo", { sendError: new Error("the host refused it") })
  await renderPanel(host, "a failed run")
  await press("▸ resume")
  expect(await pollUntil(() => host.toasts.length > 0, SETTLE)).toBe(true)
  expect(host.toasts[0]).toMatchObject({
    title: "Could not send Resume it",
    message: "the host refused it",
    variant: "error",
  })
  host.answers.sendError = undefined
  await press("▸ resume")
  expect(await pollUntil(() => host.sent.length > 1, SETTLE)).toBe(true)
})

test("with no session the press is refused before any question, and nothing is sent", async () => {
  const host = actionHost("repo", { session: undefined })
  await renderPanel(host, "a failed run")
  await press("▸ resume")
  expect(await pollUntil(() => host.toasts.length > 0, SETTLE)).toBe(true)
  expect(host.toasts[0]).toMatchObject({
    title: "Makina action refused",
    message: "Open a session first: the command is sent to it.",
    variant: "error",
  })
  expect(host.confirms).toEqual([])
  expect(host.sent).toEqual([])
})

test("a press on a row's action sends its command and does not open a task", async () => {
  const host = actionHost("repo")
  await renderPanel(host, "a plan in review")
  await press("▸ check it now")
  expect(await pollUntil(() => host.sent.length > 0, SETTLE)).toBe(true)
  expect(host.sent[0]).toMatchObject({ name: "makina-implement", text: "0001-a" })
  expect(await waitForFrame("▸ check it now")).not.toContain("×")
})

test("a press on plans opens the dashboard and hands it the plan and resolved checkout root", async () => {
  const host = actionHost("repo/packages/sub")
  await renderPanel(host, "an approval that waits")
  await press("▸ open the plan")
  expect(await pollUntil(() => host.dispatched.length > 0, SETTLE)).toBe(true)
  expect(host.dispatched).toEqual(["makina.dashboard.open"])
  expect(host.sent).toEqual([])
  expect(host.confirms).toEqual([])
  expect(host.remembered.get(DASHBOARD_FOCUS_STORAGE_KEY)).toMatchObject({ plan: "0001-a" })
  expect(host.remembered.get(DASHBOARD_FOCUS_ROOT_STORAGE_KEY)).toEqual({ root: "repo" })
})

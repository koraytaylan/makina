import { afterEach, expect, setSystemTime, spyOn, test } from "bun:test"
import { IMPLEMENT_COMMAND_NAME } from "@makina/core/commandText.ts"
import { SESSION_ID_FIELD } from "@makina/core/externalKeys.ts"
import { reloadSafeRegistry } from "@makina/core/hostRegistry.ts"
import { RUN_ADMISSION_GRACE_MS } from "@makina/core/nowAction.ts"
import { createSignal } from "solid-js"
import { READABLE_TOAST_DURATION_MS, RUN_ADMISSIONS_REGISTRY } from "../src/tuiCommand.ts"
import {
  disposeDashboardHarness,
  fixture,
  packet,
  renderDashboard,
  SLUG,
  setup,
  waitFrame,
} from "./tuiDashboardHarness.tsx"
import { recordingRunServices, servePlans, settle } from "./tuiDashboardHelpers1.tsx"
import { ownedCheckpoint } from "./tuiDashboardHelpers2.tsx"

afterEach(disposeDashboardHarness)

test("a failed reload after a loaded snapshot is flagged in the header until a reload succeeds", async () => {
  await fixture([packet("a", "Ash")])
  const harness = await renderDashboard()
  expect(setup?.captureCharFrame() ?? "").not.toContain("refresh failed")
  const dashboardModule = await import("@makina/core/dashboard.ts")
  const load = spyOn(dashboardModule, "loadDashboardPlans").mockRejectedValueOnce(
    new Error("plans unreadable"),
  )
  harness.run("refresh")
  await waitFrame("refresh failed: plans unreadable")
  const header = (setup?.captureCharFrame() ?? "").split("\n")[0] ?? ""
  expect(header).toContain("Makina")
  expect(header).toContain("refresh failed: plans unreadable")
  // The stale snapshot stays visible, and the failure is not repeated in the detail.
  const frame = setup?.captureCharFrame() ?? ""
  expect(frame).toContain("0001-widget")
  expect(frame.split("refresh failed").length - 1).toBe(1)
  load.mockRestore()
  harness.run("refresh")
  expect(await waitFrame("0001-widget", "refresh failed")).not.toContain("refresh failed")
})
test("dashboard keys are base-mode bindings that go quiet while a host dialog is modal", async () => {
  await fixture([packet("a", "Ash")])
  const harness = await renderDashboard()
  for (const id of [
    "run",
    "stop",
    "retry-task",
    "refresh",
    "close.q",
    "close.escape",
    "tree.collapse",
    "pane",
  ]) {
    expect(harness.reachable(id, "base")).toBe(true)
    expect(harness.reachable(id, "modal")).toBe(false)
  }
})
test("dashboard keys reach the dashboard only while its panel holds keyboard focus", async () => {
  await fixture([packet("a", "Ash")])
  const harness = await renderDashboard()
  const ids = ["run", "stop", "retry-task", "refresh", "close.q", "pane", "work"]
  harness.setFocused(false)
  for (const id of ids) {
    expect(harness.reachable(id, "base")).toBe(false)
  }
  harness.setFocused(true)
  for (const id of ids) {
    expect(harness.reachable(id, "base")).toBe(true)
  }
})
test("two quick run presses create exactly one run session", async () => {
  await fixture([packet("a", "Ash")])
  const harness = await renderDashboard()
  const pending = Promise.withResolvers<{ id: string }>()
  const services = recordingRunServices(harness, () => pending.promise)
  harness.run("run")
  harness.run("run")
  await settle()
  expect(services.created).toHaveBeenCalledTimes(1)
  expect(services.toasts).toEqual([
    expect.objectContaining({ title: "Makina run already requested" }),
  ])
  pending.resolve({ id: "run-session" })
  await settle()
  expect(services.sent).toEqual([
    expect.objectContaining({ name: IMPLEMENT_COMMAND_NAME, text: SLUG }),
  ])
  expect(services.toasts.at(-1)?.title).toBe("Makina run requested")
  expect(services.toasts.at(-1)?.message).toStartWith(`Sent /${IMPLEMENT_COMMAND_NAME} ${SLUG}`)
  // The sent command is still being admitted, so the plan does not show the run yet.
  services.created.mockImplementation(() => Promise.resolve({ id: "run-session" }))
  harness.run("run")
  await settle()
  expect(services.created).toHaveBeenCalledTimes(1)
  expect(services.sent).toHaveLength(1)
})
test("a UI failure after the run command was sent keeps the admission guard in place", async () => {
  await fixture([packet("a", "Ash")])
  const harness = await renderDashboard()
  const services = recordingRunServices(harness)
  Object.assign(harness.context.ui, {
    tabs: {
      enabled: () => true,
      focus: () => {
        throw new Error("tab focus failed")
      },
    },
  })
  harness.run("run")
  await settle()
  expect(services.sent).toEqual([
    expect.objectContaining({ name: IMPLEMENT_COMMAND_NAME, text: SLUG }),
  ])
  expect(services.toasts.at(-1)).toEqual(
    expect.objectContaining({
      title: "Makina run requested; follow-up UI failed",
      message: "tab focus failed",
      duration: READABLE_TOAST_DURATION_MS,
    }),
  )
  // The command was sent, so a second press inside the admission window never sends another turn.
  harness.run("run")
  await settle()
  expect(services.created).toHaveBeenCalledTimes(1)
  expect(services.sent).toHaveLength(1)
  expect(services.toasts.at(-1)?.title).toBe("Makina run already requested")
})
test("a run request in flight lives in the reload-safe registry that every dashboard instance consults", async () => {
  await fixture([packet("a", "Ash")])
  const harness = await renderDashboard()
  const admissions = reloadSafeRegistry(RUN_ADMISSIONS_REGISTRY, () => new Map<string, unknown>())
  admissions.clear()
  const pending = Promise.withResolvers<{ id: string }>()
  const services = recordingRunServices(harness, () => pending.promise)
  harness.run("run")
  await settle()
  expect(admissions.size).toBe(1)
  // A reloaded plugin instance shares only this registry, so its contents alone decide a duplicate.
  admissions.clear()
  harness.run("run")
  await settle()
  expect(services.created).toHaveBeenCalledTimes(2)
  expect(services.toasts).toEqual([])
  pending.resolve({ id: "run-session" })
  await settle()
  expect(services.sent).toHaveLength(1)
})
test("a failed run request releases the admission guard at once", async () => {
  await fixture([packet("a", "Ash")])
  const harness = await renderDashboard()
  const services = recordingRunServices(harness, () => Promise.reject(new Error("host offline")))
  harness.run("run")
  await settle()
  expect(services.toasts.at(-1)).toEqual(
    expect.objectContaining({
      title: "Could not start Makina run",
      message: "host offline",
      duration: READABLE_TOAST_DURATION_MS,
    }),
  )
  services.created.mockImplementation(() => Promise.resolve({ id: "run-session" }))
  harness.run("run")
  await settle()
  expect(services.created).toHaveBeenCalledTimes(2)
  expect(services.sent).toEqual([expect.objectContaining({ [SESSION_ID_FIELD]: "run-session" })])
})
test("an expired admission window reuses the recorded run session instead of creating one", async () => {
  await fixture([packet("a", "Ash")])
  // A fixed snapshot keeps each post-request reload within the settle frames, so the first
  // admission window is recorded before the clock moves past it.
  await servePlans((plans) => plans)
  const harness = await renderDashboard()
  const services = recordingRunServices(harness)
  harness.run("run")
  await settle()
  Object.assign(harness.context.data.session, {
    get: (id: string) => {
      if (id === "run-session") {
        return { id }
      }
    },
  })
  try {
    setSystemTime(Date.now() + RUN_ADMISSION_GRACE_MS + 1)
    harness.run("run")
    await settle()
  } finally {
    setSystemTime()
  }
  expect(services.created).toHaveBeenCalledTimes(1)
  expect(services.sent).toEqual([
    expect.objectContaining({ [SESSION_ID_FIELD]: "run-session" }),
    expect.objectContaining({ [SESSION_ID_FIELD]: "run-session" }),
  ])
})
test("a checkpoint naming the requested session releases the admission guard", async () => {
  await fixture([packet("a", "Ash")])
  const [written, setWritten] = createSignal(false)
  await servePlans((plans) => {
    if (written()) {
      return plans.map((plan) => ({
        ...plan,
        execution: "failed",
        checkpoint: ownedCheckpoint("run-session"),
      }))
    }
    return plans
  })
  const harness = await renderDashboard()
  const services = recordingRunServices(harness)
  harness.run("run")
  await settle()
  setWritten(true)
  harness.tick()
  await waitFrame("Execution: failed")
  harness.run("run")
  await settle()
  expect(services.sent).toHaveLength(2)
})
test("a landed plan is refused without creating a session", async () => {
  await fixture([packet("a", "Ash")])
  await servePlans((plans) => plans.map((plan) => ({ ...plan, execution: "complete" })))
  const harness = await renderDashboard()
  await waitFrame("Execution: complete")
  const services = recordingRunServices(harness)
  harness.run("run")
  await settle()
  expect(services.created).not.toHaveBeenCalled()
  expect(services.sent).toEqual([])
  expect(services.toasts).toEqual([
    expect.objectContaining({ message: `${SLUG} has already landed.` }),
  ])
})

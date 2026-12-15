import { afterEach, expect, test } from "bun:test"
import { mkdir } from "node:fs/promises"
import { join } from "node:path"
import { stopRequestPath } from "@makina/core/checkpoint.ts"
import { acquireAdmissionLock, acquireLock } from "@makina/core/checkpointLock.ts"
import { stopRequestReason } from "@makina/core/checkpointStop.ts"
import { PARENT_ID_KEY, PROVIDER_ID_KEY } from "@makina/core/externalKeys.ts"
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
import { DASHBOARD_TAG, openHarness, UNREUSABLE_STORED_SESSIONS } from "./tuiDashboardHelpers2.tsx"

afterEach(disposeDashboardHarness)

test("an unverified run lock is refused with its cause rather than claimed running", async () => {
  await fixture([packet("a", "Ash")])
  await servePlans((plans) =>
    plans.map((plan) => ({ ...plan, execution: "lock unverified", lockError: "corrupt lock" })),
  )
  const harness = await renderDashboard()
  await waitFrame("Execution: lock unverified")
  const services = recordingRunServices(harness)
  harness.run("run")
  await settle()
  expect(services.created).not.toHaveBeenCalled()
  expect(services.sent).toEqual([])
  expect(services.toasts).toEqual([
    expect.objectContaining({
      title: "Run lock unverified",
      message: `${SLUG} cannot start: corrupt lock`,
      variant: "info",
      duration: READABLE_TOAST_DURATION_MS,
    }),
  ])
})
test("a run whose stop is pending is refused as stopping", async () => {
  await fixture([packet("a", "Ash")])
  await servePlans((plans) => plans.map((plan) => ({ ...plan, execution: "stop requested" })))
  const harness = await renderDashboard()
  await waitFrame("Execution: stop requested")
  const services = recordingRunServices(harness)
  harness.run("run")
  await settle()
  expect(services.created).not.toHaveBeenCalled()
  expect(services.toasts).toEqual([
    expect.objectContaining({ message: `${SLUG} is stopping; wait for the stop to finish.` }),
  ])
})
test("a dashboard stop writes a marker attributed to the dashboard", async () => {
  await fixture([packet("a", "Ash")])
  await servePlans((plans) => plans.map((plan) => ({ ...plan, execution: "running" })))
  const harness = await renderDashboard()
  await waitFrame("Execution: running")
  const services = recordingRunServices(harness)
  Object.assign(harness.context.ui, { dialog: { confirm: () => Promise.resolve(true) } })
  const release = await acquireLock(root, SLUG)
  try {
    harness.run("stop")
    await settleUntil(() => services.toasts.length > 0)
    expect(await stopRequestReason(root, SLUG)).toBe("stop requested from the dashboard")
    expect(services.toasts).toEqual([expect.objectContaining({ title: "Stop requested" })])
  } finally {
    await release()
  }
})
test("a run that finishes while the stop confirmation is open reports nothing to stop", async () => {
  await fixture([packet("a", "Ash")])
  await servePlans((plans) => plans.map((plan) => ({ ...plan, execution: "running" })))
  const harness = await renderDashboard()
  await waitFrame("Execution: running")
  const services = recordingRunServices(harness)
  const release = await acquireLock(root, SLUG)
  Object.assign(harness.context.ui, {
    dialog: {
      confirm: async () => {
        await release()
        return true
      },
    },
  })
  harness.run("stop")
  await settleUntil(() => services.toasts.length > 0)
  expect(await stopRequestReason(root, SLUG)).toBeUndefined()
  expect(services.toasts).toEqual([
    expect.objectContaining({
      title: "Nothing to stop",
      message: `${SLUG} already finished; nothing to stop.`,
      variant: "info",
    }),
  ])
})
test("a stop marker that cannot be written for a live run is reported as a failure", async () => {
  await fixture([packet("a", "Ash")])
  await servePlans((plans) => plans.map((plan) => ({ ...plan, execution: "running" })))
  const harness = await renderDashboard()
  await waitFrame("Execution: running")
  const services = recordingRunServices(harness)
  Object.assign(harness.context.ui, { dialog: { confirm: () => Promise.resolve(true) } })
  const release = await acquireLock(root, SLUG)
  // A non-empty directory where the marker belongs makes the atomic rename fail.
  await mkdir(join(stopRequestPath(root, SLUG), "occupied"), { recursive: true })
  try {
    harness.run("stop")
    await settleUntil(() => services.toasts.length > 0)
    expect(services.toasts).toEqual([
      expect.objectContaining({
        title: "Could not request stop",
        variant: "error",
        duration: READABLE_TOAST_DURATION_MS,
      }),
    ])
  } finally {
    await release()
  }
})
test("a stop marker that cannot be written while admission.lock is held is reported as a failure", async () => {
  await fixture([packet("a", "Ash")])
  await servePlans((plans) => plans.map((plan) => ({ ...plan, execution: "starting" })))
  const harness = await renderDashboard()
  await waitFrame("Execution: starting")
  const services = recordingRunServices(harness)
  Object.assign(harness.context.ui, { dialog: { confirm: () => Promise.resolve(true) } })
  const release = await acquireAdmissionLock(root, SLUG)
  await mkdir(join(stopRequestPath(root, SLUG), "occupied"), { recursive: true })
  try {
    harness.run("stop")
    await settleUntil(() => services.toasts.length > 0)
    expect(services.toasts).toEqual([
      expect.objectContaining({
        title: "Could not request stop",
        variant: "error",
        duration: READABLE_TOAST_DURATION_MS,
      }),
    ])
  } finally {
    await release()
  }
})

test("a run without a selected model is refused rather than using a catalog default", async () => {
  await fixture([packet("a", "Ash")])
  const harness = await renderDashboard()
  const services = recordingRunServices(harness)
  Object.assign(harness.context.ui, { model: { current: () => undefined } })
  harness.run("run")
  await settle()
  expect(services.created).not.toHaveBeenCalled()
  expect(services.sent).toEqual([])
  expect(services.toasts).toEqual([
    expect.objectContaining({
      title: "Select a model first",
      duration: READABLE_TOAST_DURATION_MS,
    }),
  ])
})
test("a failing dashboard open is reported instead of silently doing nothing", async () => {
  await fixture()
  const h = openHarness({ create: () => Promise.reject(new Error("host offline")) })
  expect(await h.openReporting()).toEqual({
    title: "Could not open Makina",
    message: "host offline",
    variant: "error",
  })
  expect(h.focused).toEqual([])
})
test("a dashboard session store that cannot be saved is reported instead of silently doing nothing", async () => {
  await fixture()
  const h = openHarness({ saveError: new Error("storage unavailable") })
  expect(await h.openReporting()).toEqual({
    title: "Could not open Makina",
    message: "storage unavailable",
    variant: "error",
  })
  expect(h.created).toHaveBeenCalledTimes(1)
  expect(h.focused).toEqual([])
})
test("a session panel the host cannot open in this view is reported as a warning", async () => {
  await fixture()
  const h = openHarness({ panelOpens: false })
  expect(await h.openReporting()).toEqual({
    title: "Could not open Makina",
    message: "The session panel is unavailable in this view.",
    variant: "warning",
  })
  expect(h.focused).toEqual(["created-dashboard"])
})
test("the dashboard tab reuses the stored tagged session for this checkout", async () => {
  await fixture()
  const h = openHarness({
    stored: { [root]: "stored-dashboard" },
    fetched: {
      "stored-dashboard": {
        id: "stored-dashboard",
        location: { directory: root },
        metadata: DASHBOARD_TAG,
      },
    },
  })
  await h.open()
  expect(h.created).not.toHaveBeenCalled()
  expect(h.focused).toEqual(["stored-dashboard"])
  expect(h.state.byRoot[root]).toBe("stored-dashboard")
})
test("the dashboard tab prefers a listed root dashboard session over the stored one", async () => {
  await fixture()
  const h = openHarness({
    listed: [
      { id: "child", [PARENT_ID_KEY]: "x", location: { directory: root }, metadata: DASHBOARD_TAG },
      { id: "listed-dashboard", location: { directory: root }, metadata: DASHBOARD_TAG },
    ],
    stored: { [root]: "stored-dashboard" },
  })
  await h.open()
  expect(h.created).not.toHaveBeenCalled()
  expect(h.focused).toEqual(["listed-dashboard"])
  expect(h.state.byRoot[root]).toBe("listed-dashboard")
})
for (const candidate of UNREUSABLE_STORED_SESSIONS) {
  test(`a stored session ${candidate.label} is replaced by a new model-pinned dashboard session`, async () => {
    await fixture()
    const h = openHarness({
      stored: { [root]: "stored" },
      fetched: { stored: candidate.session(root) },
    })
    await h.open()
    expect(h.created).toHaveBeenCalledTimes(1)
    expect(h.created.mock.calls[0]?.[0]).toEqual({
      title: "Makina",
      location: { directory: root },
      metadata: DASHBOARD_TAG,
      model: { [PROVIDER_ID_KEY]: "provider", id: "model" },
    })
    expect(h.focused).toEqual(["created-dashboard"])
    expect(h.state.byRoot[root]).toBe("created-dashboard")
  })
}

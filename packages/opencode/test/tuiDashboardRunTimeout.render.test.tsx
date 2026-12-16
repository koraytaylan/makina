import { afterEach, expect, setSystemTime, spyOn, test } from "bun:test"
import { SESSION_ID_FIELD } from "@makina/core/externalKeys.ts"
import { reloadSafeRegistry } from "@makina/core/hostRegistry.ts"
import { RUN_ADMISSION_GRACE_MS } from "@makina/core/nowAction.ts"
import { RUN_ADMISSIONS_REGISTRY } from "../src/tuiCommand.ts"
import {
  disposeDashboardHarness,
  fixture,
  packet,
  renderDashboard,
  root,
  SLUG,
} from "./tuiDashboardHarness.tsx"
import { recordingRunServices, settle, settleUntil } from "./tuiDashboardHelpers1.tsx"

afterEach(disposeDashboardHarness)

/** Keep the host's real cancellation and timeout behavior while advancing only its deadline. */
async function shortenHostDeadline(): Promise<void> {
  const sessions = await import("@makina/core/sessions.ts")
  const bounded = sessions.boundedHostRequest
  spyOn(sessions, "boundedHostRequest").mockImplementation((work, _ms, message, signal) =>
    bounded(work, 1, message, signal),
  )
}

test("a silent session creation times out and a late answer never sends a run", async () => {
  await fixture([packet("a", "Ash")])
  const harness = await renderDashboard()
  const pending = Promise.withResolvers<{ id: string }>()
  const services = recordingRunServices(harness, () => pending.promise)
  await shortenHostDeadline()
  harness.run("run")
  await settleUntil(() => services.toasts.length > 0)
  expect(services.toasts.at(-1)?.message).toContain("creating the run session")
  expect(services.created.mock.calls[0] as unknown[]).toEqual([
    expect.anything(),
    { signal: expect.objectContaining({ aborted: true }) },
  ])
  services.created.mockResolvedValue({ id: "second" })
  harness.run("run")
  await settleUntil(() => services.sent.length === 1)
  pending.resolve({ id: "late" })
  await settle()
  expect(services.sent).toEqual([expect.objectContaining({ [SESSION_ID_FIELD]: "second" })])
})

test("an unanswered command identifies its session and holds repeat presses", async () => {
  await fixture([packet("a", "Ash")])
  const harness = await renderDashboard()
  const services = recordingRunServices(harness)
  const pending = Promise.withResolvers<void>()
  const command = spyOn(harness.context.client.session, "command").mockReturnValue(pending.promise)
  await shortenHostDeadline()
  harness.run("run")
  await settleUntil(() => services.toasts.length > 0)
  expect(command.mock.calls[0]?.[1]?.signal?.aborted).toBe(true)
  expect(services.toasts.at(-1)?.message).toContain("run-session")
  expect(services.toasts.at(-1)?.message).toContain("before trying again")
  harness.run("run")
  await settle()
  pending.resolve()
  await settle()
  expect(command).toHaveBeenCalledTimes(1)
  expect(services.toasts.at(-1)?.title).toBe("Makina run already requested")
})

test("a silent refresh after dispatch cannot keep an admission in flight", async () => {
  await fixture([packet("a", "Ash")])
  const harness = await renderDashboard()
  const services = recordingRunServices(harness)
  const pending = Promise.withResolvers<never>()
  const dashboardModule = await import("@makina/core/dashboard.ts")
  spyOn(dashboardModule, "loadDashboardPlans").mockReturnValue(pending.promise)
  await shortenHostDeadline()
  harness.run("run")
  await settleUntil(() =>
    services.toasts.some((toast) => toast.message.includes("refresh timed out")),
  )
  harness.run("run")
  await settle()
  expect(services.sent).toHaveLength(1)
  expect(services.toasts.at(-1)?.title).toBe("Makina run already requested")
})

test("a pending admission from an older plugin warns before a later press can retry", async () => {
  await fixture([packet("a", "Ash")])
  const harness = await renderDashboard()
  const services = recordingRunServices(harness)
  const admissions = reloadSafeRegistry(RUN_ADMISSIONS_REGISTRY, () => new Map<string, unknown>())
  admissions.set(JSON.stringify([root, SLUG]), { expiresAt: Number.POSITIVE_INFINITY })
  harness.run("run")
  await settle()
  expect(services.sent).toHaveLength(0)
  expect(services.toasts.at(-1)?.message).toContain("before trying again")
  try {
    setSystemTime(Date.now() + RUN_ADMISSION_GRACE_MS + 1)
    harness.run("run")
    await settle()
  } finally {
    setSystemTime()
  }
  expect(services.sent).toHaveLength(1)
})

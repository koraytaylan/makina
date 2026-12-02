/** Repair cleanup: a cleanup failure never replaces a repair's outcome or blocks the next repair. */
import { afterEach, expect, test } from "bun:test"
import { failedReport } from "@makina/core/test/developerReport.ts"
import { pollUntil } from "@makina/core/test/timing.ts"
import { closeRepairFixtures, FAST_RETRIES, fixture, lastNotice } from "./repairCommandFixture.ts"

afterEach(closeRepairFixtures)

/** How long the test waits for the repair's first worker to be spawned. */
const SPAWN_WAIT = { attempts: 200, intervalMs: 10 }

/** The unload failure counts the failed runs and repeats each run's own cleanup cause. */
const AGGREGATED_UNLOAD_CLEANUP =
  /repair cleanup failed for 1 run\(s\): repair worker cleanup failed: .*worker interrupt rejected/u

/** How many refused repair handoffs the invoking chat was told of. */
function handoffFailures(h: Awaited<ReturnType<typeof fixture>>): number {
  return h.synthetic.mock.calls.filter(([input]) =>
    input.description?.startsWith("Makina repair handoff failed"),
  ).length
}

function failWorkerInterrupts(h: Awaited<ReturnType<typeof fixture>>): void {
  h.interrupt.mockImplementation(() => Promise.reject(new Error("worker interrupt rejected")))
}

test("plugin unload names every run's cleanup cause in its aggregated failure", async () => {
  const h = await fixture()
  failWorkerInterrupts(h)
  h.setWorker(
    (_role, _text, signal) =>
      new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true })
      }),
  )
  await h.invoke()
  const pending = h.feedback()
  expect(await pollUntil(() => h.prompt.mock.calls.length > 1, SPAWN_WAIT)).toBe(true)
  await expect(h.dispose()).rejects.toThrow(AGGREGATED_UNLOAD_CLEANUP)
  expect(JSON.parse((await pending).content).ok).toBe(false)
})

test("a worker failure keeps its cause when the role cleanup also fails", async () => {
  const h = await fixture()
  await h.configure(FAST_RETRIES)
  h.setWorker(() => Promise.reject(new Error("provider rejected the repair turn")))
  failWorkerInterrupts(h)
  await h.invoke()
  const result = JSON.parse((await h.feedback()).content)
  expect(result.ok).toBe(false)
  expect(result.error).toContain("Role cleanup could not be confirmed")
  expect(result.error).toContain("provider rejected the repair turn")
  expect(result.error).toContain("Role cleanup also failed")
  expect(result.error).toContain("worker interrupt rejected")
})

test("a cleanup failure is appended to a failed repair outcome and never blocks the next repair", async () => {
  const h = await fixture()
  await h.configure(FAST_RETRIES)
  h.setWorker(() => Promise.reject(new Error("provider rejected the repair turn")))
  failWorkerInterrupts(h)
  await h.invoke()
  const result = JSON.parse((await h.feedback()).content)
  expect(result.ok).toBe(false)
  expect(result.error).toContain("Repair session cleanup also failed")
  expect(result.error).toContain("repair worker cleanup failed")
  await h.invoke()
  expect(handoffFailures(h)).toBe(0)
})

test("a failed repair keeps its outcome", async () => {
  const h = await fixture()
  await h.configure(FAST_RETRIES)
  h.setWorker(() => Promise.resolve(failedReport("proof fails", ["probe"], ["proof fails"])))
  await h.invoke()
  const result = JSON.parse((await h.feedback()).content)
  expect(result.ok).toBe(false)
  expect(result.error).toContain("Architect could not close the repair")
})

test("an admission failure is reported and the chat stays usable", async () => {
  const h = await fixture()
  h.prompt.mockRejectedValueOnce(new Error("coordination admission failed"))
  await h.invoke()
  expect(lastNotice(h)).toContain("coordination admission failed")
  expect(handoffFailures(h)).toBe(1)
  await h.invoke()
  expect(handoffFailures(h)).toBe(1)
  expect(JSON.parse((await h.feedback()).content).ok).toBe(true)
})

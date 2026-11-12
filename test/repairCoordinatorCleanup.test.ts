/** Repair coordinator cleanup: each coordinator finishes once, and cleanup failures never replace an outcome. */
import { afterEach, expect, test } from "bun:test"
import { failedReport } from "./developerReport.ts"
import {
  ADMISSION_CLEANUP_FINISH,
  closeRepairFixtures,
  coordinatorFinishes,
  FAST_RETRIES,
  failCoordinatorInterrupt,
  fixture,
  LOOP_FINISH,
  lastNotice,
  RETRIED_FINISH,
} from "./repairCommandFixture.ts"

afterEach(closeRepairFixtures)

test("a self-declared orchestrator success cannot replace a terminal host-reviewed result", async () => {
  const h = await fixture()
  h.endEarly("Everything is repaired, trust me")
  await h.invoke()
  const result = JSON.parse((await h.feedback()).content)
  expect(result.ok).toBe(false)
  expect(result.error).toContain("verified terminal state")
  expect(h.create).toHaveBeenCalledTimes(1)
  // The drive confirmed the coordinator finished, so cleanup never finishes it again.
  expect(coordinatorFinishes(h)).toBe(1)
})

test("a driver failure with an unconfirmed coordinator finish retries the finish once", async () => {
  const h = await fixture()
  h.endEarly("Everything is repaired, trust me")
  failCoordinatorInterrupt(h, LOOP_FINISH)
  await h.invoke()
  const result = JSON.parse((await h.feedback()).content)
  expect(result.ok).toBe(false)
  expect(result.error).toContain("verified terminal state")
  expect(result.error).toContain("Task orchestrator cleanup also failed")
  expect(coordinatorFinishes(h)).toBe(RETRIED_FINISH)
})

/** The unload failure counts the failed runs and repeats each run's own cleanup cause. */
const AGGREGATED_UNLOAD_CLEANUP =
  /repair subagent cleanup failed for 1 run\(s\): repair subagent cleanup failed: .*host interrupt rejected/u

test("plugin unload names every run's cleanup cause in its aggregated failure", async () => {
  const h = await fixture()
  failCoordinatorInterrupt(h, ADMISSION_CLEANUP_FINISH)
  await h.invoke()
  await expect(h.dispose()).rejects.toThrow(AGGREGATED_UNLOAD_CLEANUP)
})

test("a worker failure keeps its cause when the role cleanup also fails", async () => {
  const h = await fixture()
  await h.configure(FAST_RETRIES)
  h.setWorker(() => Promise.reject(new Error("provider rejected the repair turn")))
  h.interrupt.mockImplementation((input) => {
    if (input.sessionID === "repair-child") {
      return Promise.resolve()
    }
    return Promise.reject(new Error("worker interrupt rejected"))
  })
  await h.invoke()
  const result = JSON.parse((await h.feedback()).content)
  expect(result.ok).toBe(false)
  expect(result.error).toContain("Role cleanup could not be confirmed")
  expect(result.error).toContain("provider rejected the repair turn")
  expect(result.error).toContain("Role cleanup also failed")
  expect(result.error).toContain("worker interrupt rejected")
})

test("a verified repair finishes its coordinator exactly once", async () => {
  const h = await fixture()
  await h.invoke()
  expect(JSON.parse((await h.feedback()).content).ok).toBe(true)
  expect(coordinatorFinishes(h)).toBe(1)
})

test("a coordinator finish failure after host-verified acceptance keeps the verified result", async () => {
  const h = await fixture()
  failCoordinatorInterrupt(h, LOOP_FINISH)
  await h.invoke()
  const result = JSON.parse((await h.feedback()).content)
  expect(result.ok).toBe(true)
  expect(result.feedback).toContain("independently verified")
  expect(result.feedback).toContain("Repair coordinator failed after the host's terminal outcome")
  expect(result.feedback).toContain("host interrupt rejected")
  // The orchestrator's own report survives a failure that only happened while closing it.
  expect(result.feedback).toContain("Verified task ")
  expect(result.feedback).not.toContain("Orchestrator summary unavailable")
  expect(result.feedback).not.toContain("cleanup could not be confirmed")
  expect(coordinatorFinishes(h)).toBe(RETRIED_FINISH)
})

test("a coordinator cleanup failure keeps a verified result and never blocks the next repair", async () => {
  const h = await fixture()
  failCoordinatorInterrupt(h, LOOP_FINISH, RETRIED_FINISH)
  await h.invoke()
  const result = JSON.parse((await h.feedback()).content)
  expect(result.ok).toBe(true)
  expect(result.feedback).toContain("independently verified")
  expect(result.feedback).toContain("cleanup could not be confirmed")
  expect(result.feedback).toContain("host interrupt rejected")
  await h.invoke()
  expect(lastNotice(h)).not.toContain("Makina repair handoff failed")
  expect(JSON.parse((await h.feedback()).content).ok).toBe(true)
})

test("a failed repair finishes its coordinator once and keeps its outcome", async () => {
  const h = await fixture()
  await h.configure(FAST_RETRIES)
  h.setWorker(() => Promise.resolve(failedReport("proof fails", ["probe"], ["proof fails"])))
  await h.invoke()
  const result = JSON.parse((await h.feedback()).content)
  expect(result.ok).toBe(false)
  expect(result.error).toContain("The repair needs your answers before it can continue")
  expect(coordinatorFinishes(h)).toBe(1)
})

test("a cleanup failure is appended to a failed repair outcome rather than replacing it", async () => {
  const h = await fixture()
  await h.configure(FAST_RETRIES)
  failCoordinatorInterrupt(h, LOOP_FINISH, RETRIED_FINISH)
  h.setWorker(() => Promise.resolve(failedReport("proof fails", ["probe"], ["proof fails"])))
  await h.invoke()
  const result = JSON.parse((await h.feedback()).content)
  expect(result.ok).toBe(false)
  expect(result.error).toContain("The repair needs your answers before it can continue")
  expect(result.error).toContain("Repair coordinator failed after the host's terminal outcome")
  expect(result.error).toContain("cleanup also failed")
  expect(result.error).toContain("host interrupt rejected")
  await h.invoke()
  expect(lastNotice(h)).not.toContain("Makina repair handoff failed")
})

test("an admission failure is reported with its cleanup failure and the chat stays usable", async () => {
  const h = await fixture()
  failCoordinatorInterrupt(h, ADMISSION_CLEANUP_FINISH)
  h.prompt.mockRejectedValueOnce(new Error("coordination admission failed"))
  await h.invoke()
  const relayed = lastNotice(h)
  expect(relayed).toContain("coordination admission failed")
  expect(relayed).toContain("cleanup also failed")
  await h.invoke()
  expect(lastNotice(h)).not.toContain("Makina repair handoff failed")
  expect(JSON.parse((await h.feedback()).content).ok).toBe(true)
})

import { expect, spyOn, test } from "bun:test"
import { saveCheckpoint, stopRequestPath } from "../src/checkpoint.ts"
import { acquireAdmissionLock, acquireSelfRepairLock } from "../src/checkpointLock.ts"
import { requestStop, stopRequestReason } from "../src/checkpointStop.ts"
import { loadDashboardPlans } from "../src/dashboard.ts"
import { canRequestStop, offeredForImplementation } from "../src/dashboardRun.ts"
import { RunLocks } from "../src/lockOwner.ts"
import { settleStopping } from "../src/modeRuns.ts"
import type { RunEnding } from "../src/pluginContract.ts"
import { PluginLifetime } from "../src/pluginLifetime.ts"
import { repairFailedRun } from "../src/pluginSelfRepair.ts"
import { holdRepairPlans } from "../src/repairStopHold.ts"
import { watchStep } from "../src/watchPass.ts"
import { baseCheckpoint } from "./checkpointFixtures.ts"
import { seedPermissionPlan } from "./dashboardFixtures.ts"
import { initTestRepository, scratchDirectories } from "./execution.ts"
import { BLOCKER, dependencies, SLUG, supervisionOf } from "./pluginSelfRepairFixture.ts"
import { within } from "./timing.ts"
import { watchSessionFixture } from "./watchSessionFixture.ts"

const scratch = scratchDirectories("makina-watch-repair-")

test("a watch stop between refused admission and automatic repair stops that repair before a role starts", async () => {
  const root = await scratch()
  const runLocks = new RunLocks()
  const release = await acquireAdmissionLock(root, SLUG, { runLocks })
  await release()
  const session = watchSessionFixture(root)
  const stop = new AbortController()
  const ending = Promise.withResolvers<RunEnding>()
  const logged = Promise.withResolvers<string>()
  const settlement = settleStopping(
    {
      ...session,
      stop: stop.signal,
      start: session.ports.start,
      runStopSource: "watch",
      log: logged.resolve,
    },
    SLUG,
    { result: { content: BLOCKER }, settled: ending.promise, runLocks },
  )
  try {
    stop.abort()
    expect(await within(logged.promise, "stop between locks")).toContain(
      "the watch no longer owns the run",
    )
    expect(await stopRequestReason(root, SLUG)).toBeUndefined()
    let ran = false
    const supervision = supervisionOf(new PluginLifetime(), () => {
      ran = true
      return Promise.reject(new Error("unexpected repair"))
    })
    const end = await within(
      repairFailedRun({ ...dependencies(root), runLocks }, BLOCKER, supervision, {
        prior: undefined,
      }),
      "the repair's end",
    )
    const reason = "stop requested from /makina-watch stop"
    expect(end).toEqual({ kind: "stopped", reason })
    expect(await stopRequestReason(root, SLUG)).toBe(reason)
    expect(ran).toBe(false)
  } finally {
    ending.resolve("unfinished")
    await within(settlement, "the stopped watch")
  }
})

test.each(["repairing", "stopping"])(
  "watch remembers a failed run while its external repair is %s",
  async (state) => {
    const root = await scratch()
    await initTestRepository(root)
    await seedPermissionPlan(root)
    const slug = "0001-partial"
    const session = watchSessionFixture(root)
    const save = spyOn(session, "saveHistory")
    const start = spyOn(session.ports, "start")
    const watch = { ...session, mode: { ...session, start, stop: session.control.signal } }
    await saveCheckpoint(
      root,
      baseCheckpoint(root, { slug, phase: "failed", failureReason: "failure" }),
    )
    const release = await acquireSelfRepairLock(root, slug)
    try {
      if (state === "stopping") {
        await requestStop(root, slug, "chat")
      }
      expect(await watchStep(watch)).toMatchObject({ kind: "wait" })
      expect([...watch.attempted]).toEqual([slug])
      expect(save).toHaveBeenCalledTimes(1)
    } finally {
      await release()
    }
    await saveCheckpoint(root, baseCheckpoint(root, { slug }))
    expect(await watchStep(watch)).toMatchObject({
      kind: "wait",
      reason: expect.stringContaining(`${slug} is stopped and needs your decision`),
    })
    expect(start).not.toHaveBeenCalled()
  },
)

test("the dashboard offers stop during a manual repair and the watch waits without spending an attempt", async () => {
  const root = await scratch()
  await initTestRepository(root)
  await seedPermissionPlan(root)
  const slug = "0001-partial"
  await saveCheckpoint(
    root,
    baseCheckpoint(root, { slug, phase: "failed", failureReason: "failure" }),
  )
  await Bun.write(stopRequestPath(root, slug), "earlier stop")
  const watch = watchSessionFixture(root)
  const hold = await holdRepairPlans(root, [slug], () => undefined)
  try {
    const [plan] = await loadDashboardPlans(root)
    expect(plan).toMatchObject({ execution: "repairing", manualRepair: true })
    expect(canRequestStop(plan)).toBe(true)
    expect(offeredForImplementation(plan)).toBe(false)
    expect(await watchStep(watch)).toMatchObject({
      kind: "wait",
      reason: expect.stringContaining("being repaired"),
    })
    expect(watch.attempted.size).toBe(0)
  } finally {
    await hold.release()
  }
  const [plan] = await loadDashboardPlans(root)
  expect(offeredForImplementation(plan)).toBe(true)
})

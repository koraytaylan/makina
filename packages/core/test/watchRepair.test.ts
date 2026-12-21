import { expect, spyOn, test } from "bun:test"
import { mkdir } from "node:fs/promises"
import { saveCheckpoint, stopRequestPath } from "../src/checkpoint.ts"
import { acquireAdmissionLock, acquireSelfRepairLock } from "../src/checkpointLock.ts"
import { liftAutomaticRepairStop, requestStop, stopRequestReason } from "../src/checkpointStop.ts"
import { loadDashboardPlans } from "../src/dashboard.ts"
import { canRequestStop, offeredForImplementation } from "../src/dashboardRun.ts"
import { startFactory } from "../src/factory.ts"
import { RunLocks } from "../src/lockOwner.ts"
import { autoImplementTargets, plansLeftForPerson, settleStopping } from "../src/modeRuns.ts"
import { nowView } from "../src/nowView.ts"
import type { RunEnding } from "../src/pluginContract.ts"
import { PluginLifetime } from "../src/pluginLifetime.ts"
import { repairEnd, repairFailedRun } from "../src/pluginSelfRepair.ts"
import { holdRepairPlans } from "../src/repairStopHold.ts"
import { watchStep } from "../src/watchPass.ts"
import { baseCheckpoint } from "./checkpointFixtures.ts"
import { seedPermissionPlan } from "./dashboardFixtures.ts"
import { initTestRepository, scratchDirectories } from "./execution.ts"
import { cardsOf, inputs, NOW, only } from "./nowViewFixture.ts"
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

test.each(["failed", "before admission"])(
  "automatic repair ending %s leaves the plan for a person across fresh scans and starts",
  async (phase) => {
    const root = await scratch()
    await initTestRepository(root)
    await seedPermissionPlan(root)
    const slug = "0001-partial"
    const deps = dependencies(root)
    deps.plan.slug = slug
    if (phase === "failed") {
      await saveCheckpoint(root, baseCheckpoint(root, { slug, phase, failureReason: BLOCKER }))
    }
    const release = await acquireSelfRepairLock(root, slug)
    const lifetime = new PluginLifetime()
    try {
      await repairEnd(deps, "Last blocker remains", {
        lifetime,
        priorAttempts: 0,
        stopCause: () => "unused",
        budget: { judged: 2, remaining: 1 },
      })
    } finally {
      lifetime.end()
      await release()
    }
    const plans = await loadDashboardPlans(root)
    const block = only(nowView(inputs({ plans }), NOW))
    expect(block.sentence).toContain("Automatic repair")
    const [card] = cardsOf(block, "needs-you")
    expect(card?.cause).toContain("Last blocker remains")
    expect(card?.cause).toContain("2 repairs")
    expect(card?.cause?.includes(BLOCKER)).toBe(phase === "failed")
    expect(await autoImplementTargets(root)).toEqual([])
    expect(await plansLeftForPerson(root)).toEqual([
      { slug, reason: expect.stringContaining("/makina-implement 0001-partial") },
    ])
    const watch = watchSessionFixture(root)
    expect(await watchStep(watch)).toMatchObject({
      kind: "wait",
      reason: expect.stringContaining("Automatic repair"),
    })
    expect(watch.attempted.size).toBe(0)
    await watch.leftNotices.close()
    const marker = Bun.file(stopRequestPath(root, slug))
    const before = await marker.text()
    await expect(startFactory({ ...deps, unattended: true })).rejects.toThrow("Automatic repair")
    expect(await marker.text()).toBe(before)
    if (phase === "failed") {
      await liftAutomaticRepairStop(root, slug)
    } else {
      const finish = await acquireAdmissionLock(root, slug)
      await finish()
    }
    expect(await stopRequestReason(root, slug)).toBeUndefined()
    expect(await autoImplementTargets(root)).toEqual([{ slug, resumed: phase === "failed" }])
  },
)

test("a source-only automatic repair marker still holds the plan until lifted", async () => {
  const root = await scratch()
  await initTestRepository(root)
  await seedPermissionPlan(root)
  const slug = "0001-partial"
  const release = await acquireSelfRepairLock(root, slug)
  try {
    await requestStop(root, slug, "automatic-repair")
  } finally {
    await release()
  }
  expect(await autoImplementTargets(root)).toEqual([])
  expect(await liftAutomaticRepairStop(root, slug)).toBe(true)
  expect(await autoImplementTargets(root)).toEqual([{ slug, resumed: false }])
})

test("an unreadable stop marker blocks unattended admission without clearing the marker", async () => {
  const root = await scratch()
  await initTestRepository(root)
  await seedPermissionPlan(root)
  const deps = dependencies(root)
  deps.plan.slug = "0001-partial"
  await mkdir(stopRequestPath(root, deps.plan.slug), { recursive: true })
  const [plan] = await loadDashboardPlans(root)
  expect(plan.readError).toContain("cannot read the stop marker")
  expect(await autoImplementTargets(root)).toEqual([])
  await expect(startFactory({ ...deps, unattended: true })).rejects.toThrow(
    "cannot read the stop marker",
  )
  expect(await stopRequestReason(root, deps.plan.slug)).toBeDefined()
})

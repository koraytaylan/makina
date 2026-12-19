import { expect, spyOn, test } from "bun:test"
import { writeFactoryConfigText } from "../src/config.ts"
import { watchStep } from "../src/watchPass.ts"
import { seedPermissionPlan } from "./dashboardFixtures.ts"
import { initTestRepository, scratchDirectories } from "./execution.ts"
import { DELIVERY, inReview, saved } from "./nowViewFixture.ts"
import { watchSessionFixture } from "./watchSessionFixture.ts"

const scratch = scratchDirectories("makina-watch-settings-")

function planSource(title: string): string {
  return ["[source]", 'kind = "plans"', `title = "${title}"`, ""].join("\n")
}

test("the watch reselects a plan after a settings edit during its start notice, without spending an attempt", async () => {
  const root = await scratch()
  await initTestRepository(root)
  await seedPermissionPlan(root)
  const slug = "0001-partial"
  const selected = planSource("partial")
  await writeFactoryConfigText(root, selected)
  const session = watchSessionFixture(root)
  const start = spyOn(session.ports, "start").mockResolvedValue({
    result: { content: "started", started: true },
    settled: Promise.resolve("unfinished"),
  })
  const save = spyOn(session, "saveHistory")
  const watch = { ...session, mode: { ...session, start, stop: session.control.signal } }
  spyOn(watch.notify, "notice").mockImplementationOnce(() =>
    writeFactoryConfigText(root, planSource("other")),
  )

  expect(await watchStep(watch)).toEqual({ kind: "next" })
  expect(start).not.toHaveBeenCalled()
  expect(save).not.toHaveBeenCalled()
  expect(watch.attempted.size).toBe(0)
  expect(await watchStep(watch)).toMatchObject({
    kind: "wait",
    reason: expect.stringContaining("leaves out 1 unfinished plan"),
  })
  await writeFactoryConfigText(root, selected)
  expect(await watchStep(watch)).toEqual({ kind: "next" })
  expect(start).toHaveBeenCalledTimes(1)
  expect(start.mock.calls[0]?.[3]?.planFilter).toEqual({ title: "partial" })
  expect([...watch.attempted]).toEqual([slug])
})

test("a settings edit during a request lookup prevents a feedback round of a newly excluded plan", async () => {
  const root = await scratch()
  await initTestRepository(root)
  const first = "0001-first"
  const second = "0002-second"
  const dashboard = await import("../src/dashboard.ts")
  const loads = spyOn(dashboard, "loadDashboardPlans").mockResolvedValue([
    inReview(first),
    inReview(second),
  ])
  const watch = watchSessionFixture(root)
  const open = {
    result: { content: "still open" },
    settled: Promise.resolve("unfinished" as const),
  }
  const start = spyOn(watch.ports, "start")
    .mockResolvedValue(open)
    .mockImplementationOnce(async () => {
      await writeFactoryConfigText(root, planSource("first"))
      return open
    })
  try {
    expect(await watchStep(watch)).toEqual({ kind: "next" })
    expect(start.mock.calls.map(([slug, , lookOnly]) => [slug, lookOnly])).toEqual([[first, false]])
    await watchStep(watch)
    expect(start.mock.calls.map(([slug, , lookOnly]) => [slug, lookOnly])).toEqual([
      [first, false],
      [first, false],
      [second, true],
    ])
    expect(watch.attempted.size).toBe(0)
  } finally {
    loads.mockRestore()
  }
})

test("the watch records a request closed before a settings edit restarts the pass", async () => {
  const root = await scratch()
  await initTestRepository(root)
  const first = "0001-first"
  const second = "0002-second"
  const dashboard = await import("../src/dashboard.ts")
  const loads = spyOn(dashboard, "loadDashboardPlans").mockResolvedValue([
    inReview(first),
    inReview(second),
  ])
  const watch = watchSessionFixture(root)
  const start = spyOn(watch.ports, "start").mockImplementationOnce(async () => {
    loads.mockResolvedValue([
      inReview(first, {
        execution: "stopped",
        checkpoint: saved(first, { phase: "stopped", delivery: { ...DELIVERY, closed: true } }),
      }),
      inReview(second),
    ])
    await writeFactoryConfigText(root, planSource("first"))
    return { result: { content: "closed" }, settled: Promise.resolve("unfinished") }
  })
  try {
    expect(await watchStep(watch)).toEqual({ kind: "next" })
    expect(start).toHaveBeenCalledTimes(1)
    expect([...watch.attempted]).toEqual([first])
  } finally {
    loads.mockRestore()
  }
})

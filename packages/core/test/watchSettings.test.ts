import { expect, spyOn, test } from "bun:test"
import { mkdir, rename, writeFile } from "node:fs/promises"
import { writeFactoryConfigText } from "../src/config.ts"
import { SESSION_ID_FIELD } from "../src/externalKeys.ts"
import { PLAN_STATUS_DOCUMENT, planDirPath, planStatusPath } from "../src/planPaths.ts"
import { startImplementationRun } from "../src/pluginImplementTool.ts"
import { watchStep } from "../src/watchPass.ts"
import { seedPermissionPlan } from "./dashboardFixtures.ts"
import {
  deliverySettingsLines,
  REPOSITORY,
  reviewFixture,
  savedRun,
  TOKEN,
  TOKEN_VARIABLE,
} from "./deliverySettleFixtures.ts"
import { withEnv } from "./env.ts"
import { initTestRepository, scratchDirectories } from "./execution.ts"
import { withFakeGithub } from "./fakeGithub.ts"
import { DELIVERY, inReview, saved } from "./nowViewFixture.ts"
import { watchSessionFixture } from "./watchSessionFixture.ts"

const scratch = scratchDirectories("makina-watch-settings-")

function planSource(title: string): string {
  return ["[source]", 'kind = "plans"', `title = "${title}"`, ""].join("\n")
}

test("renaming a plan during its start notice leaves it eligible without spending an attempt", async () => {
  const root = await scratch()
  await initTestRepository(root)
  const dir = await seedPermissionPlan(root)
  const slug = "0001-partial"
  const status = planStatusPath(dir)
  const selected = "# Plan 0001 — Billing\n"
  await writeFile(status, selected)
  await writeFactoryConfigText(root, planSource("billing"))
  const session = watchSessionFixture(root)
  const start = spyOn(session.ports, "start").mockResolvedValue({
    result: { content: "started", started: true },
    settled: Promise.resolve("unfinished"),
  })
  const save = spyOn(session, "saveHistory")
  const watch = { ...session, mode: { ...session, start, stop: session.control.signal } }
  spyOn(watch.notify, "notice").mockImplementationOnce(() =>
    writeFile(status, "# Plan 0001 — Payroll\n"),
  )

  expect(await watchStep(watch)).toEqual({ kind: "next" })
  expect(start).not.toHaveBeenCalled()
  expect(save).not.toHaveBeenCalled()
  expect(watch.attempted.size).toBe(0)
  expect(await watchStep(watch)).toMatchObject({
    kind: "wait",
    reason: expect.stringContaining("leaves out 1 unfinished plan"),
  })
  await writeFile(status, selected)
  expect(await watchStep(watch)).toEqual({ kind: "next" })
  expect(start).toHaveBeenCalledTimes(1)
  expect([...watch.attempted]).toEqual([slug])
})

test("an unreadable title during a start notice defers only that plan's attempt", async () => {
  const root = await scratch()
  await initTestRepository(root)
  const dir = await seedPermissionPlan(root)
  const slug = "0001-partial"
  const other = "0002-billing"
  const status = planStatusPath(dir)
  const otherDir = planDirPath(root, other)
  await mkdir(otherDir, { recursive: true })
  await writeFile(planStatusPath(otherDir), "# Plan 0002 — Billing\n")
  await writeFile(status, "# Plan 0001 — Billing\n")
  await writeFactoryConfigText(root, planSource("billing"))
  const session = watchSessionFixture(root)
  const start = spyOn(session.ports, "start").mockResolvedValue({
    result: { content: "started", started: true },
    settled: Promise.resolve("unfinished"),
  })
  const save = spyOn(session, "saveHistory")
  const watch = { ...session, mode: { ...session, start, stop: session.control.signal } }
  const notices = spyOn(watch.notify, "notice").mockImplementationOnce(async () => {
    await rename(status, `${status}.saved`)
    await mkdir(status)
  })
  expect(await watchStep(watch)).toEqual({ kind: "next" })
  expect(start).not.toHaveBeenCalled()
  expect(save).not.toHaveBeenCalled()
  expect(watch.deferredStarts.get(slug)).toContain(`could not read ${PLAN_STATUS_DOCUMENT}`)
  expect(notices).toHaveBeenCalledWith(
    expect.stringContaining(`${slug} cannot start: could not read`),
    watch.control.signal,
  )
  expect(await watchStep(watch)).toEqual({ kind: "next" })
  expect(start.mock.calls.map(([target]) => target)).toEqual([other])
  expect([...watch.attempted]).toEqual([other])
})

test("renaming a plan during another request lookup leaves its request eligible for settlement only", async () => {
  const root = await scratch()
  await initTestRepository(root)
  const first = "0001-first"
  const second = "0002-second"
  const firstDir = planDirPath(root, first)
  const secondDir = planDirPath(root, second)
  await mkdir(firstDir, { recursive: true })
  await mkdir(secondDir, { recursive: true })
  await writeFile(planStatusPath(firstDir), "# Plan 0001 — Billing\n")
  await writeFile(planStatusPath(secondDir), "# Plan 0002 — Billing\n")
  await writeFactoryConfigText(root, planSource("billing"))
  const dashboard = await import("../src/dashboard.ts")
  const loads = spyOn(dashboard, "loadDashboardPlans").mockResolvedValue([
    inReview(first, { title: "Billing" }),
    inReview(second, { title: "Billing" }),
  ])
  const watch = watchSessionFixture(root)
  const open = {
    result: { content: "still open" },
    settled: Promise.resolve("unfinished" as const),
  }
  const start = spyOn(watch.ports, "start")
    .mockResolvedValue(open)
    .mockImplementationOnce(async () => {
      await writeFile(planStatusPath(secondDir), "# Plan 0002 — Payroll\n")
      return open
    })
  try {
    await watchStep(watch)
    expect(start.mock.calls.map(([slug, , lookOnly]) => [slug, lookOnly])).toEqual([
      [first, false],
      [second, true],
    ])
    expect(watch.attempted.size).toBe(0)
  } finally {
    loads.mockRestore()
  }
})

test("renaming the selected plan while trusted feedback arrives admits no feedback round", async () => {
  await withFakeGithub({ repository: REPOSITORY, token: TOKEN }, async (github) => {
    const fixture = await reviewFixture(github)
    const { root, slug, deps, checkpoint } = fixture
    const dir = planDirPath(root, slug)
    const status = planStatusPath(dir)
    await mkdir(dir, { recursive: true })
    await writeFile(status, "# Plan 0001 — Billing\n")
    await writeFactoryConfigText(
      root,
      ['base_branch = "main"', ...deliverySettingsLines(github), planSource("billing")].join("\n"),
    )
    github.submitReview(fixture.number, {
      author: { login: "ana", permission: "write" },
      state: "CHANGES_REQUESTED",
      body: "Rename it",
    })
    const dashboard = await import("../src/dashboard.ts")
    const loads = spyOn(dashboard, "loadDashboardPlans").mockResolvedValue([
      inReview(slug, { title: "Billing", checkpoint }),
    ])
    const delivery = await import("../src/deliveryLook.ts")
    const look = delivery.lookAtDelivery
    const looks = spyOn(delivery, "lookAtDelivery").mockImplementationOnce(async (...args) => {
      const result = await look(...args)
      expect(result.kind).toBe("changes")
      await writeFile(status, "# Plan 0001 — Payroll\n")
      return result
    })
    const admission = await import("../src/pluginAdmission.ts")
    const admit = spyOn(admission, "admitBackgroundRun").mockResolvedValue({
      kind: "failed",
      error: new Error("unexpected admission"),
    })
    const watch = watchSessionFixture(root)
    const start = spyOn(watch.ports, "start").mockImplementation(
      (_slug, signal, withoutRound, config) =>
        startImplementationRun(
          { lifetime: watch.lifetime } as never,
          { ...deps, config: config ?? deps.config },
          { [SESSION_ID_FIELD]: watch.sessionId, signal },
          { byMode: true, withoutRound },
        ),
    )
    try {
      await withEnv({ [TOKEN_VARIABLE]: TOKEN }, async () => {
        const step = await watchStep(watch)
        expect(admit).not.toHaveBeenCalled()
        expect(step).toEqual({ kind: "next" })
        await watchStep(watch)
        expect(start.mock.calls.map(([, , withoutRound]) => withoutRound)).toEqual([false, true])
      })
      expect(watch.attempted.size).toBe(0)
      expect(await savedRun(fixture)).toEqual(checkpoint)
    } finally {
      admit.mockRestore()
      looks.mockRestore()
      loads.mockRestore()
    }
  })
})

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

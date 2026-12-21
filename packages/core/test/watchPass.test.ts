/** Plan reads, run observation and admission across passes of one watch. */
import { afterEach, expect, spyOn, test } from "bun:test"
import { writeFile } from "node:fs/promises"
import { join } from "node:path"
import { backgroundRunKey } from "../src/backgroundRun.ts"
import { runLockPath, saveCheckpoint } from "../src/checkpoint.ts"
import { acquireAdmissionLock, acquireLock, acquireSelfRepairLock } from "../src/checkpointLock.ts"
import { writeFactoryConfigText } from "../src/config.ts"
import type { DashboardPlan } from "../src/dashboardTypes.ts"
import { INVOKING_SESSION_ID_KEY, SESSION_ID_FIELD } from "../src/externalKeys.ts"
import { intakeStep } from "../src/intake.ts"
import { intakeDirectory, intakeFileName, saveIntakeRecord } from "../src/intakeRecord.ts"
import { noop } from "../src/noop.ts"
import type { RunEnding } from "../src/pluginContract.ts"
import { startImplementationRun } from "../src/pluginImplementTool.ts"
import { PluginLifetime } from "../src/pluginLifetime.ts"
import { trackRunEnding } from "../src/supervisedRuns.ts"
import { watchStep } from "../src/watchPass.ts"
import type { WatchSession } from "../src/watchSession.ts"
import { baseCheckpoint, plantStaleOwnerlessLock } from "./checkpointFixtures.ts"
import { parsedLines } from "./configRefusal.ts"
import { seedPermissionPlan } from "./dashboardFixtures.ts"
import { initTestRepository, scratchDirectories } from "./execution.ts"
import { deliveryLines, githubLines } from "./factoryDeliveryFixture.ts"
import { withFakeGithub } from "./fakeGithub.ts"
import {
  admittedIssue,
  approvedRecord,
  intakeSource,
  LABEL,
  REPOSITORY,
  TOKEN,
} from "./intakeFixture.ts"
import { within } from "./timing.ts"
import { watchSessionFixture } from "./watchSessionFixture.ts"

const scratch = scratchDirectories("makina-watch-pass-")
const spies: Array<{ mockRestore: () => void }> = []

afterEach(() => {
  while (spies.length > 0) {
    spies.pop()?.mockRestore()
  }
})

test("the watch waits for a second manual run of the same plan before intake and counts the plan once", async () => {
  const root = await scratch()
  await initTestRepository(root)
  await seedPermissionPlan(root)
  const slug = "0001-partial"
  const session = watchSessionFixture(root)
  const source = spyOn(session.ports, "source")
  const manual = (ending: RunEnding) => {
    const run = Promise.withResolvers<RunEnding>()
    trackRunEnding(backgroundRunKey(root, slug), run.promise)
    spyOn(session.notify, "notice").mockImplementationOnce(() => {
      run.resolve(ending)
      return Promise.resolve()
    })
    return within(watchStep(session), "manual run").finally(() => run.resolve(ending))
  }
  expect(await manual("unfinished")).toEqual({ kind: "next" })
  expect(await manual("halted")).toEqual({ kind: "halted", slug })
  expect(source).not.toHaveBeenCalled()
  expect([...session.attempted]).toEqual([slug])
})

test.each(["local", "external"] as const)(
  "the watch waits for each %s run of a plan and leaves it stopped after settlement",
  async (owner) => {
    const root = await scratch()
    await initTestRepository(root)
    await seedPermissionPlan(root)
    const slug = "0001-partial"
    const session = watchSessionFixture(root)
    const save = spyOn(session, "saveHistory")
    const start = spyOn(session.ports, "start")
    const watch = { ...session, mode: { ...session, start, stop: session.control.signal } }
    const expected = {
      local: { kind: "next" },
      external: { kind: "wait", reason: `${slug} is already running` },
    } as const
    const manual = async () => {
      const release = await acquireLock(root, slug)
      const run = Promise.withResolvers<RunEnding>()
      try {
        await saveCheckpoint(root, baseCheckpoint(root, { slug, phase: "running" }))
        const waiting = Promise.withResolvers<void>()
        if (owner === "local") {
          trackRunEnding(backgroundRunKey(root, slug), run.promise)
          spyOn(watch.notify, "notice").mockImplementationOnce(() => {
            waiting.resolve()
            return Promise.resolve()
          })
        }
        const step = watchStep(watch)
        await within(Promise.race([waiting.promise, step]), "watch observes the manual run")
        await saveCheckpoint(root, baseCheckpoint(root, { slug }))
        await release()
        run.resolve("unfinished")
        expect(await within(step, "manual run stopped")).toEqual(expected[owner])
      } finally {
        await release()
        run.resolve("unfinished")
      }
      expect(await watchStep(watch)).toMatchObject({
        kind: "wait",
        reason: expect.stringContaining(`${slug} is stopped and needs your decision`),
      })
    }
    await manual()
    await manual()
    expect(start).not.toHaveBeenCalled()
    expect([...watch.attempted]).toEqual([slug])
    expect(save).toHaveBeenCalledTimes(1)
  },
)

test("a competing admission and an unverified lock leave an interrupted plan eligible", async () => {
  const root = await scratch()
  await initTestRepository(root)
  await seedPermissionPlan(root)
  const slug = "0001-partial"
  const watch = watchSessionFixture(root)
  await saveCheckpoint(root, baseCheckpoint(root, { slug, phase: "running" }))
  const save = spyOn(watch, "saveHistory")
  const releaseAdmission = await acquireAdmissionLock(root, slug)
  try {
    expect(await watchStep(watch)).toEqual({ kind: "wait", reason: `${slug} is already starting` })
    const release = await acquireLock(root, slug)
    try {
      // The run lock is held, but the admission still proves, so no task runs yet.
      expect(await watchStep(watch)).toEqual({
        kind: "wait",
        reason: `${slug} is already starting`,
      })
    } finally {
      await release()
    }
  } finally {
    await releaseAdmission()
  }
  await plantStaleOwnerlessLock(runLockPath(root, slug))
  expect(await watchStep(watch)).toMatchObject({
    kind: "wait",
    reason: expect.stringContaining(`${slug} may be running; its lock cannot be verified`),
  })
  expect(watch.attempted.size).toBe(0)
  expect(save).not.toHaveBeenCalled()
})

test("idle watchStep pass loads dashboard plans only once across underway check, review check, and target selection", async () => {
  const root = await scratch()
  await initTestRepository(root)
  const dashboardModule = await import("../src/dashboard.ts")
  const samplePlan: DashboardPlan = {
    slug: "0001-done",
    title: "Done",
    status: "completed",
    progress: "1/1",
    outcome: "Done",
    scope: "",
    tasks: [],
    files: [],
    staged: false,
    execution: "complete",
  }
  const loadSpy = spyOn(dashboardModule, "loadDashboardPlans").mockResolvedValue([samplePlan])
  spies.push(loadSpy)
  const step = await watchStep(watchSessionFixture(root))
  expect(step).toEqual({
    kind: "wait",
    reason: "nothing to do: no plan is waiting to be implemented",
  })
  expect(loadSpy).toHaveBeenCalledTimes(1)
})

test("a scoped watch finds its item's plans even if an unrelated intake record is damaged", async () => {
  await withFakeGithub({ repository: REPOSITORY, token: TOKEN }, async (github) => {
    const issue = admittedIssue(github, "Selected")
    const unrelated = admittedIssue(github, "Unrelated")
    const root = await scratch()
    await initTestRepository(root)
    await writeFactoryConfigText(
      root,
      [
        ...githubLines(github.url),
        "[source]",
        'kind = "github"',
        'approve = "manual"',
        `labels = ["${LABEL}"]`,
        "",
      ].join("\n"),
    )
    const source = intakeSource(github)
    const slug = "0001-add"
    await saveIntakeRecord(root, approvedRecord(github, issue, slug))
    const directory = await intakeDirectory(root, source.target)
    await writeFile(join(directory, intakeFileName(String(unrelated))), "{")
    const session = watchSessionFixture(root)
    expect(
      await watchStep({
        ...session,
        item: String(issue),
        tracker: source.target.tracker,
        ports: { ...session.ports, intake: intakeStep, source: () => Promise.resolve(source) },
      }),
    ).toMatchObject({ kind: "ended", notice: expect.stringContaining(`its plans (${slug})`) })
    expect(github.requests).toEqual([])
  })
})

function competingStarts(root: string, slug: string) {
  const session = watchSessionFixture(root)
  const lifetime = new PluginLifetime()
  const config = parsedLines(...githubLines("http://127.0.0.1:9"), ...deliveryLines())
  const competitors = [
    () => acquireLock(root, "0001-other"),
    () => acquireAdmissionLock(root, slug),
    () => acquireSelfRepairLock(root, slug),
  ]
  let attempts = 0
  const mode: WatchSession["mode"] = {
    ...session,
    stop: session.control.signal,
    runStopSource: "watch",
    start: async (target, signal) => {
      const compete = competitors[attempts]
      attempts += 1
      if (compete === undefined) {
        return {
          result: { content: "invalid plan" },
          settled: Promise.resolve("unfinished" as const),
        }
      }
      const release = await compete()
      try {
        return await startImplementationRun(
          { lifetime } as never,
          {
            root,
            config,
            plan: { slug: target, relPath: `docs/plans/${target}/PLAN.md` } as never,
            api: {} as never,
            toolCalling: "code-mode",
            log: noop,
            [INVOKING_SESSION_ID_KEY]: session.sessionId,
          },
          { [SESSION_ID_FIELD]: session.sessionId, signal },
        )
      } finally {
        await release()
      }
    },
  }
  return { watch: { ...session, mode }, count: () => attempts, competitors: competitors.length }
}

test("watch retries after a competing run or admission takes the lock during start, but counts a definitive refusal", async () => {
  const root = await scratch()
  await initTestRepository(root)
  const dashboard = await import("../src/dashboard.ts")
  const slug = "0002-next"
  spies.push(
    spyOn(dashboard, "loadDashboardPlans").mockResolvedValue([
      {
        slug,
        title: "Next",
        status: "approved",
        progress: "0/1",
        outcome: "",
        scope: "",
        tasks: [],
        files: [],
        staged: false,
        execution: "not started",
      },
    ]),
  )
  const { watch, count, competitors } = competingStarts(root, slug)
  expect(await watchStep(watch)).toMatchObject({
    kind: "wait",
    reason: expect.stringContaining("0001-other"),
  })
  expect(watch.attempted.has(slug)).toBe(false)
  expect(await watchStep(watch)).toMatchObject({ kind: "wait" })
  expect(watch.attempted.has(slug)).toBe(false)
  expect(await watchStep(watch)).toMatchObject({
    kind: "wait",
    reason: expect.stringContaining("repairing"),
  })
  expect(watch.attempted.has(slug)).toBe(false)
  expect(await watchStep(watch)).toEqual({ kind: "next" })
  expect(watch.attempted.has(slug)).toBe(true)
  expect(watch.activity.last).toContain("could not start 0002-next")
  expect(await watchStep(watch)).toMatchObject({ reason: expect.stringContaining("invalid plan") })
  expect(count()).toBe(competitors + 1)
})

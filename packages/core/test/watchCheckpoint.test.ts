import { describe, expect, spyOn, test } from "bun:test"
import { writeFile } from "node:fs/promises"
import { join } from "node:path"
import process from "node:process"
import { CHECKPOINT_FILE, saveCheckpoint, slugDir } from "../src/checkpoint.ts"
import { autoImplementTargets, planStart } from "../src/modeRuns.ts"
import {
  PLAN_SCOPE_DOCUMENT,
  PLAN_STATUS_DOCUMENT,
  TASK_PACKETS_DIRECTORY,
} from "../src/planPaths.ts"
import { watchStep } from "../src/watchPass.ts"
import { baseCheckpoint } from "./checkpointFixtures.ts"
import { seedPermissionPlan, withoutAccess } from "./dashboardFixtures.ts"
import { initTestRepository, scratchDirectories } from "./execution.ts"
import { watchSessionFixture } from "./watchSessionFixture.ts"

const scratch = scratchDirectories("makina-watch-checkpoint-")

describe.skipIf(process.getuid?.() === 0)("plan read failures", () => {
  test("unreadable plan records are reconsidered without spending a mode attempt", async () => {
    const root = await scratch()
    await initTestRepository(root)
    const dir = await seedPermissionPlan(root)
    const session = watchSessionFixture(root)
    const start = spyOn(session.ports, "start").mockResolvedValue({
      result: { content: "started", started: true },
      settled: Promise.resolve("unfinished"),
    })
    const watch = { ...session, mode: { ...session, start, stop: session.control.signal } }
    await withoutAccess(
      [join(dir, PLAN_SCOPE_DOCUMENT), join(dir, PLAN_STATUS_DOCUMENT)],
      async () => {
        expect(await autoImplementTargets(root)).toEqual([])
        expect(await watchStep(watch)).toMatchObject({
          kind: "wait",
          reason: expect.stringContaining(
            "0001-partial cannot start: could not read the plan files",
          ),
        })
        expect(start).not.toHaveBeenCalled()
        expect(watch.attempted.size).toBe(0)
      },
    )
    expect(await watchStep(watch)).toEqual({ kind: "next" })
    expect(start).toHaveBeenCalledTimes(1)
  })

  test("a packet read failure at admission waits while an invalid plan spends its attempt", async () => {
    const root = await scratch()
    await initTestRepository(root)
    const dir = await seedPermissionPlan(root)
    const session = watchSessionFixture(root)
    const watch = {
      ...session,
      mode: {
        ...session,
        start: planStart({ log: session.log } as never, session),
        stop: session.control.signal,
      },
    }
    await withoutAccess([join(dir, TASK_PACKETS_DIRECTORY, "0101-a.md")], async () => {
      expect(await watchStep(watch)).toEqual({ kind: "next" })
      expect(await watchStep(watch)).toMatchObject({
        kind: "wait",
        reason: expect.stringContaining("0101-a.md"),
      })
      expect(watch.attempted.size).toBe(0)
    })
    watch.deferredStarts.clear()
    expect(await watchStep(watch)).toEqual({ kind: "next" })
    expect(watch.attempted.has("0001-partial")).toBe(true)
  })
})
test("an unreadable checkpoint waits without using the watch attempt and is reconsidered after recovery", async () => {
  const root = await scratch()
  await initTestRepository(root)
  await seedPermissionPlan(root)
  const slug = "0001-partial"
  const saved = baseCheckpoint(root, { slug })
  await saveCheckpoint(root, saved)
  const file = join(slugDir(root, slug), CHECKPOINT_FILE)
  await writeFile(file, "{")
  const session = watchSessionFixture(root)
  const start = spyOn(session.ports, "start").mockResolvedValue({
    result: { content: "started", started: true },
    settled: Promise.resolve("unfinished"),
  })
  const watch = { ...session, mode: { ...session, start, stop: session.control.signal } }
  expect(await watchStep(watch)).toEqual({
    kind: "wait",
    reason: `${slug} cannot start: the checkpoint is invalid`,
  })
  expect(start).not.toHaveBeenCalled()
  expect(watch.attempted.size).toBe(0)
  expect(await Bun.file(file).text()).toBe("{")
  await saveCheckpoint(root, saved)
  expect(await watchStep(watch)).toEqual({ kind: "next" })
  expect(start).toHaveBeenCalledTimes(1)
  expect(watch.attempted.has(slug)).toBe(true)
})

import { expect, spyOn, test } from "bun:test"
import { writeFile } from "node:fs/promises"
import { join } from "node:path"
import { CHECKPOINT_FILE, saveCheckpoint, slugDir } from "../src/checkpoint.ts"
import { watchStep } from "../src/watchPass.ts"
import { baseCheckpoint } from "./checkpointFixtures.ts"
import { seedPermissionPlan } from "./dashboardFixtures.ts"
import { initTestRepository, scratchDirectories } from "./execution.ts"
import { watchSessionFixture } from "./watchSessionFixture.ts"

const scratch = scratchDirectories("makina-watch-checkpoint-")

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

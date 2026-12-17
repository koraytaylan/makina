import { expect, spyOn, test } from "bun:test"
import { saveCheckpoint } from "../src/checkpoint.ts"
import { acquireSelfRepairLock } from "../src/checkpointLock.ts"
import { requestStop } from "../src/checkpointStop.ts"
import { watchStep } from "../src/watchPass.ts"
import { baseCheckpoint } from "./checkpointFixtures.ts"
import { seedPermissionPlan } from "./dashboardFixtures.ts"
import { initTestRepository, scratchDirectories } from "./execution.ts"
import { watchSessionFixture } from "./watchSessionFixture.ts"

const scratch = scratchDirectories("makina-watch-repair-")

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

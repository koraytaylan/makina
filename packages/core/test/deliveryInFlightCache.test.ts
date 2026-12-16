import { expect, spyOn, test } from "bun:test"
import { readFile, rm, utimes, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { CHECKPOINT_FILE, saveCheckpoint, slugDir } from "../src/checkpoint.ts"
import { acquireLock } from "../src/checkpointLock.ts"
import { inFlightRefusal } from "../src/deliveryInFlight.ts"
import { baseCheckpoint } from "./checkpointFixtures.ts"
import { DELIVERING, inReview, NEXT, REVIEWED, repository, URL } from "./deliveryInFlightFixture.ts"

test("delivery reuses only stable checkpoints, still checking live locks, replacements, damage and removal", async () => {
  const root = await repository()
  const file = join(slugDir(root, REVIEWED), CHECKPOINT_FILE)
  const scan = () => inFlightRefusal(root, NEXT, DELIVERING)
  await saveCheckpoint(root, baseCheckpoint(root, { slug: REVIEWED }))
  const settled = new Date(0)
  await utimes(file, settled, settled)
  const reads = spyOn(await import("../src/checkpoint.ts"), "loadCheckpoint")
  try {
    expect(await scan()).toBeUndefined()
    expect(await scan()).toBeUndefined()
    expect(reads).toHaveBeenCalledTimes(1)
    const release = await acquireLock(root, REVIEWED)
    try {
      expect(await scan()).toContain(`${REVIEWED} is running`)
    } finally {
      await release()
    }
    await inReview(root, REVIEWED)
    await utimes(file, settled, settled)
    expect(await scan()).toContain(URL)
    expect(await scan()).toContain(URL)
    expect(reads).toHaveBeenCalledTimes(2)
    await writeFile(file, "{")
    await utimes(file, settled, settled)
    expect(await scan()).toContain("invalid factory checkpoint")
    expect(await readFile(file, "utf8")).toBe("{")
    await rm(file)
    expect(await scan()).toBeUndefined()
  } finally {
    reads.mockRestore()
  }
})

test("delivery never reuses a checkpoint dated in the future", async () => {
  const root = await repository()
  await inReview(root, REVIEWED)
  const future = new Date("2100-01-01")
  await utimes(join(slugDir(root, REVIEWED), CHECKPOINT_FILE), future, future)
  const reads = spyOn(await import("../src/checkpoint.ts"), "loadCheckpoint")
  try {
    expect(await inFlightRefusal(root, NEXT, DELIVERING)).toContain(URL)
    expect(await inFlightRefusal(root, NEXT, DELIVERING)).toContain(URL)
    expect(reads).toHaveBeenCalledTimes(2)
  } finally {
    reads.mockRestore()
  }
})

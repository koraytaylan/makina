import { describe, expect, spyOn, test } from "bun:test"
import { mkdir, utimes } from "node:fs/promises"
import { slugDir } from "../src/checkpoint.ts"
import { MAX_LOCK_FREE_DIRECTORIES } from "../src/dashboardLocks.ts"
import { loadFactoryProgress } from "../src/factoryProgress.ts"
import { formatPlanNumber } from "../src/planNumbers.ts"
import { mapBounded } from "../src/sequential.ts"
import {
  OLD_LOCK_TIME,
  scratch,
  tasksModule,
  writeCheckpoint,
  writeProgressFixture,
} from "./factoryProgressFixtures.ts"
import {
  registerCountingTests,
  registerIdentityMemoTests,
  registerSessionProgressTest,
  registerTolerantTaskTest,
  registerUnreadablePacketTests,
} from "./factoryProgressTasks.ts"

describe("factory task progress", () => {
  registerCountingTests()
  registerSessionProgressTest()
  registerTolerantTaskTest()
  registerUnreadablePacketTests()
  registerIdentityMemoTests()
})

test("retries a transient packet read failure even when packet identities do not change", async () => {
  const root = await scratch()
  const slug = "0001-memo"
  await writeProgressFixture(root, slug)
  await writeCheckpoint(root, slug, { phase: "stopped" })
  const reads = spyOn(tasksModule, "readPlanTasks").mockResolvedValueOnce({
    tasks: [],
    readError: "could not read the plan files",
  })
  try {
    expect(await loadFactoryProgress(root, "session-1")).toMatchObject({
      slug,
      readError: "could not read the plan files",
    })
    const recovered = await loadFactoryProgress(root, "session-1")
    expect(recovered).toMatchObject({ slug, completed: 0, total: 2 })
    expect(recovered?.readError).toBeUndefined()
    expect(await loadFactoryProgress(root, "session-1")).toEqual(recovered)
    expect(reads).toHaveBeenCalledTimes(2)
  } finally {
    reads.mockRestore()
  }
})

test("a progress scan larger than the lock cache lists only the overflow on its next pass", async () => {
  const root = await scratch()
  const overflow = 128
  const width = 16
  const directories = Array.from({ length: MAX_LOCK_FREE_DIRECTORIES + overflow }, (_, index) =>
    slugDir(root, `${formatPlanNumber(index + 1)}-history`),
  )
  await mapBounded(directories, width, async (dir) => {
    await mkdir(dir, { recursive: true })
    await utimes(dir, OLD_LOCK_TIME, OLD_LOCK_TIME)
  })
  expect(await loadFactoryProgress(root, "other")).toBeUndefined()
  const listings = spyOn(await import("node:fs/promises"), "readdir")
  try {
    expect(await loadFactoryProgress(root, "other")).toBeUndefined()
    const history = new Set(directories)
    expect(listings.mock.calls.filter(([path]) => history.has(String(path)))).toHaveLength(overflow)
  } finally {
    listings.mockRestore()
  }
})

import { describe, expect, spyOn, test } from "bun:test"
import { loadFactoryProgress } from "../src/factoryProgress.ts"
import {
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

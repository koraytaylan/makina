/** A view in another process is told that a card changed, without waiting for its next poll. */
import { expect, test } from "bun:test"
import { startOperation } from "../src/operation.ts"
import { followWorkCards } from "../src/workCardWatch.ts"
import { initTestRepository, scratchDirectories } from "./execution.ts"
import { within } from "./timing.ts"

const scratch = scratchDirectories("makina-work-card-watch-")

test("the first card of a repository tells a follower that began before it", async () => {
  const root = await scratch()
  await initTestRepository(root)
  const told = Promise.withResolvers<boolean>()
  const follower = followWorkCards(() => told.resolve(true))
  await follower.follow(root)
  const operation = await startOperation(root, {
    name: "Repair",
    running: "Repairing",
    title: "the failed run",
    note: "The repair was accepted.",
  })
  try {
    expect(await within(told.promise, "the follower to be told")).toBe(true)
  } finally {
    follower.stop()
    await operation.settle()
  }
})

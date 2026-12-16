import { expect, test } from "bun:test"
import { readFile } from "node:fs/promises"
import { runLockPath } from "../src/checkpoint.ts"
import { OWNERLESS_LOCK, plantStaleOwnerlessLock } from "./checkpointFixtures.ts"
import { mergeOnForge } from "./deliveryFixtures.ts"
import { REPOSITORY, refusedSettlement, reviewFixture, TOKEN } from "./deliverySettleFixtures.ts"
import { withFakeGithub } from "./fakeGithub.ts"

test("another plan's unverifiable run lock refuses the landing and explains why", async () => {
  await withFakeGithub({ repository: REPOSITORY, token: TOKEN }, async (github) => {
    const fixture = await reviewFixture(github)
    github.merge(fixture.number, await mergeOnForge(fixture, "merge"))
    const other = "0002-other"
    const lock = runLockPath(fixture.root, other)
    await plantStaleOwnerlessLock(lock)
    expect(await refusedSettlement(fixture)).toEqual({
      report: expect.stringContaining(
        `${other}'s locks could not be verified (cannot determine owner of ${lock}`,
      ),
      phase: "review",
      unchanged: true,
      worktree: true,
    })
    expect(await readFile(lock, "utf8")).toBe(OWNERLESS_LOCK)
  })
})

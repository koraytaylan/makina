/** A repair refreshes the spent plan-amendment budget of every unfinished task, and only those. */
import { afterEach, expect, setDefaultTimeout, test } from "bun:test"
import { loadCheckpoint, saveCheckpoint } from "../src/checkpoint.ts"
import { refreshAmendmentBudgets } from "../src/recover.ts"
import { removeFixtures } from "./execution.ts"
import { fixture, RECOVERY_TEST_TIMEOUT_MS, recoveryDirectories, SLUG } from "./recoverFixture.ts"

setDefaultTimeout(RECOVERY_TEST_TIMEOUT_MS)
afterEach(() => removeFixtures(recoveryDirectories.splice(0)))

test("a repair refreshes the amendment budget of unfinished tasks and keeps finished ones", async () => {
  const h = await fixture()
  const task = (stage: "review" | "done" | "develop", amendmentAttempts?: number) => ({
    stage,
    worktree: "/tmp/task",
    branch: "makina/0004-recovery/task",
    transientRetries: 0,
    gateAttempts: 0,
    reviewAttempts: 0,
    mergeAttempts: 0,
    ...(amendmentAttempts !== undefined && { amendmentAttempts }),
  })
  h.checkpoint.tasks = {
    spent: task("review", 1),
    done: task("done", 1),
    fresh: task("develop"),
  }
  await saveCheckpoint(h.root, h.checkpoint)

  await refreshAmendmentBudgets(h.root, h.checkpoint)

  const saved = await loadCheckpoint(h.root, SLUG)
  expect(saved?.tasks.spent?.amendmentAttempts).toBe(0)
  expect(saved?.tasks.done?.amendmentAttempts).toBe(1)
  expect(saved?.tasks.fresh?.amendmentAttempts).toBeUndefined()
})

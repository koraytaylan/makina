import { expect, test } from "bun:test"
import { writeFile } from "node:fs/promises"
import { join } from "node:path"
import { checkoutState, sameCheckout } from "../src/checkoutSnapshot.ts"
import { loadCheckpoint, registeredTask } from "../src/checkpoint.ts"
import type { TaskCheckpoint } from "../src/checkpointTypes.ts"
import { gitOk } from "../src/git.ts"
import { commitAll } from "../src/gitTree.ts"
import { assertReadOnlyReview } from "../src/taskReviewVerdict.ts"
import { baseCheckpoint, COMMIT_OID_LENGTH } from "./checkpointFixtures.ts"
import { initTestRepository, scratchDirectories } from "./execution.ts"

const scratch = scratchDirectories("makina-review-read-only-")

/** A commit no repository holds, so a checkout cannot be returned to it. */
const MISSING_COMMIT = "0".repeat(COMMIT_OID_LENGTH)

/** The reviewed task of the fixture run. */
const TASK = "a"

/** What the checkpoint says of a checkout its reviewer changed and the host could not return. */
const REVIEWER_LEFT = "its reviewer changed it and the host could not restore the reviewed snapshot"

/**
 * A clean checkout on its task branch, as a review pins it, with the task's state in the checkpoint
 * of a run whose root is a directory of its own.
 */
async function reviewedCheckout() {
  const worktree = await scratch()
  await initTestRepository(worktree, "task")
  await writeFile(join(worktree, "work.ts"), "reviewed\n")
  await commitAll(worktree, "test: the reviewed snapshot")
  const root = await scratch()
  const tstate: TaskCheckpoint = { ...registeredTask(), worktree, branch: "task" }
  const checkpoint = baseCheckpoint(root, { tasks: { [TASK]: tstate } })
  const task = { deps: { root }, checkpoint, tstate, worktree }
  const saved = async () => (await loadCheckpoint(root, checkpoint.slug))?.tasks[TASK]
  return { root: worktree, task, saved, pinned: await checkoutState(worktree) }
}

test("an untouched reviewed checkout passes the read-only check", async () => {
  const { root, task, pinned } = await reviewedCheckout()
  await assertReadOnlyReview(task, pinned)
  expect(sameCheckout(pinned, await checkoutState(root))).toBe(true)
})

test("a check requested after the queued read starts takes a fresh snapshot", async () => {
  const { task, pinned } = await reviewedCheckout()
  const first = assertReadOnlyReview(task, pinned)
  expect(assertReadOnlyReview(task, pinned)).toBe(first)
  await Promise.resolve()
  const next = assertReadOnlyReview(task, pinned)
  expect(next).not.toBe(first)
  await Promise.all([first, next])
})

test("a reviewer's edits, new files and branch switch are undone before the review fails", async () => {
  const { root, task, pinned } = await reviewedCheckout()
  await gitOk(root, ["switch", "-q", "-c", "reviewer-side-branch"])
  await writeFile(join(root, "work.ts"), "reviewer edit\n")
  await writeFile(join(root, "added.ts"), "reviewer file\n")
  await expect(assertReadOnlyReview(task, pinned)).rejects.toThrow(
    "Read-only task reviewer changed the checkout; review and prior proofs are invalid; the host restored the reviewed snapshot",
  )
  expect(task.tstate.checkoutLeft).toBeUndefined()
  expect(sameCheckout(pinned, await checkoutState(root))).toBe(true)
  expect(await Bun.file(join(root, "work.ts")).text()).toBe("reviewed\n")
  expect(await Bun.file(join(root, "added.ts")).exists()).toBe(false)
})

test("a checkout the host cannot return to its reviewed snapshot fails the review, says so and is marked as left as found on the task's saved state", async () => {
  const { root, task, saved, pinned } = await reviewedCheckout()
  await writeFile(join(root, "work.ts"), "reviewer edit\n")
  await expect(assertReadOnlyReview(task, { ...pinned, head: MISSING_COMMIT })).rejects.toThrow(
    "the host could not restore the reviewed snapshot",
  )
  const left = { head: MISSING_COMMIT, reason: REVIEWER_LEFT }
  expect(task.tstate.checkoutLeft).toEqual(left)
  expect((await saved())?.checkoutLeft).toEqual(left)
})

test("reviewers queued together all reject the same mutation before the next clean check", async () => {
  const { root, task, pinned } = await reviewedCheckout()
  await writeFile(join(root, "work.ts"), "reviewer edit\n")
  const checks = await Promise.allSettled([
    assertReadOnlyReview(task, pinned),
    assertReadOnlyReview(task, pinned),
    assertReadOnlyReview(task, pinned),
  ])
  expect(checks.map((check) => check.status)).toEqual(["rejected", "rejected", "rejected"])
  await assertReadOnlyReview(task, pinned)
  expect(sameCheckout(pinned, await checkoutState(root))).toBe(true)
})

test.each([
  ["restored", (head: string) => head],
  ["could not restore", () => MISSING_COMMIT],
])(
  "a changed checkout the host %s leaves no saved scope verdict of its round to reuse",
  async (_outcome, pinnedHead) => {
    const { root, task, saved, pinned } = await reviewedCheckout()
    // A sibling scope's reviewer delivered beside the edit: its verdict judged a tree that was never the snapshot.
    task.tstate.reviewRound = {
      key: "the round's inputs",
      verdicts: { "scope-1": { verdict: "ACCEPT", findings: [] } },
    }
    await writeFile(join(root, "work.ts"), "reviewer edit\n")
    await expect(
      assertReadOnlyReview(task, { ...pinned, head: pinnedHead(pinned.head) }),
    ).rejects.toThrow("Read-only task reviewer changed the checkout")
    expect(task.tstate.reviewRound).toBeUndefined()
    expect(await saved()).toBeDefined()
    expect((await saved())?.reviewRound).toBeUndefined()
  },
)

test("a freshly evaluated module copy's read-only check waits for the check its predecessor has under way", async () => {
  const { root, task, pinned } = await reviewedCheckout()
  // A query suffix makes Bun evaluate a second, independent copy of the module, as a reload may.
  const reloaded = (await import(
    `../src/taskReviewVerdict.ts?reload=${Date.now()}`
  )) as typeof import("../src/taskReviewVerdict.ts")
  await writeFile(join(root, "work.ts"), "reviewer edit\n")
  const checks = await Promise.allSettled([
    assertReadOnlyReview(task, pinned),
    reloaded.assertReadOnlyReview(task, pinned),
  ])
  // One serializer for the process: the second copy's check finds the checkout already restored.
  expect(checks.map((check) => check.status)).toEqual(["rejected", "fulfilled"])
  expect(sameCheckout(pinned, await checkoutState(root))).toBe(true)
})

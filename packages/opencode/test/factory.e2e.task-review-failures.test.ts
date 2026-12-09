import { expect, spyOn, test } from "bun:test"
import { writeFile } from "node:fs/promises"
import { join } from "node:path"
import { loadCheckpoint } from "@makina/core/checkpoint.ts"
import { gitOk } from "@makina/core/git.ts"
import { MAX_TAKEOVER_CORRECTIONS } from "@makina/core/taskRetry.ts"
import { MAX_REVIEW_DELIVERY_RETRIES } from "@makina/core/taskReviewDelivery.ts"
import { sh } from "@makina/core/test/execution.ts"
import type { ScriptHandler } from "./factoryE2eFakeSession.ts"
import { FACTORY_TEST_TIMEOUT_MS, RUN_LOG, registerFactoryE2eHooks } from "./factoryE2eFixtures.ts"
import { harness } from "./factoryE2eHarness.ts"
import { checkoutOf, DEVELOP, devWork, verdictReply } from "./factoryE2eScripts.ts"

registerFactoryE2eHooks()

/** What a reviewer that breaks its read-only rule writes over the task's module. */
const REVIEWER_EDIT = "unverified reviewer edit\n"

/** The rounds that judge one snapshot before an architect is asked: its own and the fresh ones. */
const ROUNDS_OF_ONE_SNAPSHOT = 1 + MAX_REVIEW_DELIVERY_RETRIES

/** The architect's passes once it has the task: the takeover and its corrections, each judged by one round. */
const ARCHITECT_PASSES = 1 + MAX_TAKEOVER_CORRECTIONS

test("a task reviewer cannot change source and accept its own unverified edit", async () => {
  const h = await harness("mutating-task-review", "true", {
    develop: DEVELOP,
    review: async ({ prompt }) => {
      await writeFile(join(checkoutOf(prompt), "src/mathmod.ts"), REVIEWER_EDIT)
      return verdictReply("ACCEPT")
    },
  })
  const result = await h.run()
  expect(result).toStartWith("failed:")
  expect(result).toContain("Read-only task reviewer changed the checkout")
  expect(result).toContain("the host restored the reviewed snapshot")
  const checkpoint = await loadCheckpoint(h.root, "0001-add-math-module")
  const task = checkpoint?.tasks["add-math-functions"]
  expect(task?.stage).toBe("failed")
  expect(await Bun.file(join(h.root, "src/mathmod.ts")).exists()).toBe(false)
  // The reviewer's edit is neither in the task's checkout nor committed on its branch.
  const branch = task?.branch ?? ""
  const kept = await Bun.file(join(task?.worktree ?? "", "src/mathmod.ts")).text()
  expect(kept).not.toContain(REVIEWER_EDIT)
  expect((await gitOk(h.root, ["show", `${branch}:src/mathmod.ts`])).trim()).toBe(kept.trim())
})

test("a task reviewer that switches branches at the reviewed commit is refused", async () => {
  const h = await harness("branch-switching-task-review", "true", {
    develop: DEVELOP,
    review: async ({ prompt }) => {
      // Same commit, clean tree: only the checked-out branch differs.
      await sh(checkoutOf(prompt), "git switch -q -c reviewer-side-branch")
      return verdictReply("ACCEPT")
    },
  })
  const result = await h.run()
  expect(result).toStartWith("failed:")
  expect(result).toContain("Read-only task reviewer changed the checkout")
  expect(result).toContain("the host restored the reviewed snapshot")
  const checkpoint = await loadCheckpoint(h.root, "0001-add-math-module")
  const task = checkpoint?.tasks["add-math-functions"]
  expect(task?.stage).toBe("failed")
  expect(await Bun.file(join(h.root, "src/mathmod.ts")).exists()).toBe(false)
  // The task's checkout is on its own branch again, and the failure is recorded there.
  const branch = task?.branch ?? ""
  const worktree = task?.worktree ?? ""
  expect((await gitOk(worktree, ["symbolic-ref", "--short", "HEAD"])).trim()).toBe(branch)
  const subjectOf = async (ref: string) =>
    (await gitOk(h.root, ["log", "-1", "--format=%s", ref])).trim()
  expect(await subjectOf(branch)).toBe("chore: mark task add-math-functions failed")
  expect(await subjectOf("reviewer-side-branch")).not.toBe(await subjectOf(branch))
})

test(
  "a review that keeps rejecting without naming a finding is judged again by fresh reviewers, then put to the architect, and fails the task on that cause",
  async () => {
    const fixes: string[] = []
    let reviews = 0
    const implement: ScriptHandler = ({ prompt }) => {
      if (prompt.includes("Reviewer notes:")) {
        fixes.push(prompt)
      }
      return devWork(prompt)
    }
    const h = await harness("finding-less-rejection", "true", {
      develop: implement,
      takeover: implement,
      review: () => {
        reviews += 1
        return verdictReply("REJECT")
      },
    })
    const result = await h.run()
    const cause = "rejected the work but left no finding to fix"
    expect(result, h.logs.join("\n")).toStartWith("failed:")
    expect(result).toContain(`${cause} after ${MAX_REVIEW_DELIVERY_RETRIES} fresh rounds`)
    const task = (await loadCheckpoint(h.root, "0001-add-math-module"))?.tasks["add-math-functions"]
    expect(task?.stage).toBe("failed")
    expect(task?.reviewRecoveries).toBe(MAX_REVIEW_DELIVERY_RETRIES)
    // Each fresh round is announced; the spent budget then buys no further round of a snapshot.
    for (let round = 1; round <= MAX_REVIEW_DELIVERY_RETRIES; round += 1) {
      expect(h.logs).toContainEqual(
        expect.stringContaining(
          `${cause}; the host reviews the same snapshot again with fresh reviewers (${round}/${MAX_REVIEW_DELIVERY_RETRIES})`,
        ),
      )
    }
    expect(reviews).toBe(ROUNDS_OF_ONE_SNAPSHOT + ARCHITECT_PASSES)
    expect(
      h.api.created.filter((entry) => String(entry.title).startsWith("Architect: 0101")),
    ).toHaveLength(ARCHITECT_PASSES)
    // No implementer was asked to fix an empty list of findings, and nothing landed.
    expect(fixes).toEqual([])
    expect(await Bun.file(join(h.root, "src/mathmod.ts")).exists()).toBe(false)
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test("a failure record that cannot be committed is logged while the task still fails", async () => {
  const h = await harness("unrecorded-task-failure", "true", {
    develop: DEVELOP,
    review: async ({ prompt }) => {
      await writeFile(join(checkoutOf(prompt), "src/mathmod.ts"), REVIEWER_EDIT)
      return verdictReply("ACCEPT")
    },
  })
  const gitModule = await import("@makina/core/git.ts")
  const original = gitModule.gitOk
  let refused = 0
  const stub = spyOn(gitModule, "gitOk").mockImplementation((cwd, args, options) => {
    if (options?.input?.startsWith("chore: mark task add-math-functions failed")) {
      refused += 1
      return Promise.reject(new Error("simulated failure-record commit refusal"))
    }
    return original(cwd, args, options)
  })
  let result: string
  try {
    result = await h.run()
  } finally {
    stub.mockRestore()
  }
  expect(refused).toBe(1)
  expect(result).toStartWith("failed:")
  expect(h.logs).toContain(
    `${RUN_LOG}task add-math-functions: failure record not committed: simulated failure-record commit refusal`,
  )
  const checkpoint = await loadCheckpoint(h.root, "0001-add-math-module")
  expect(checkpoint?.tasks["add-math-functions"].stage).toBe("failed")
})

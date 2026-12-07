import { expect, test } from "bun:test"
import { execFileSync } from "node:child_process"
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { gitOk } from "@makina/core/git.ts"
import { sh } from "@makina/core/test/execution.ts"
import { INTEGRATION_WORKTREE_PATH } from "./factoryE2eConflictHelpers.ts"
import { PLAN_RECORD_PATH, registerFactoryE2eHooks, TASK_0101 } from "./factoryE2eFixtures.ts"
import { harness } from "./factoryE2eHarness.ts"
import { ACCEPT, DEVELOP } from "./factoryE2eScripts.ts"

registerFactoryE2eHooks()

test("repairs committed plan drift before the final gates and verifies again without replaying tasks", async () => {
  const h = await harness(
    "record-repair",
    "true",
    {
      develop: DEVELOP,
      review: ACCEPT,
    },
    { secondTask: true },
  )
  // Drift is committed on the plan branch between the last landing and the final gates.
  const record = h.logs.push.bind(h.logs)
  h.logs.push = (...lines: string[]): number => {
    if (lines.some((line) => line.includes("starting the final plan gates"))) {
      const worktree = join(h.root, INTEGRATION_WORKTREE_PATH)
      writeFileSync(join(worktree, PLAN_RECORD_PATH, "PLAN.md"), "# Changed scope\n")
      writeFileSync(join(worktree, PLAN_RECORD_PATH, "ARCHITECTURE.md"), "# Changed architecture\n")
      writeFileSync(
        join(worktree, PLAN_RECORD_PATH, "tasks/0101-add-math-functions.md"),
        TASK_0101.replace("verify-mathmod.ts", "weakened.ts"),
      )
      execFileSync("git", ["add", "--", PLAN_RECORD_PATH], { cwd: worktree })
      execFileSync("git", ["commit", "-qm", "chore: simulate committed plan drift"], {
        cwd: worktree,
      })
    }
    return record(...lines)
  }
  const report = await h.run()
  expect(report).toStartWith("completed:")
  expect(h.logs.some((line) => line.includes("repaired plan record"))).toBe(true)
  expect(
    h.api.prompts.filter((prompt) => prompt.startsWith("You are the factory developer")),
  ).toHaveLength(2)
  expect(
    (await sh(h.root, "bun run checks/verify-mathmod.ts && bun run checks/verify-mathops.ts")).code,
  ).toBe(0)
  expect(await gitOk(h.root, ["log", "--format=%s"])).toContain(
    "chore: land plan 0001-add-math-module",
  )
  expect(await gitOk(h.root, ["status", "--porcelain"])).toBe("")
})

import { expect, test } from "bun:test"
import { execFileSync } from "node:child_process"
import { writeFile } from "node:fs/promises"
import { join } from "node:path"
import { loadCheckpoint } from "@makina/core/checkpoint.ts"
import { gitOk, shortOid } from "@makina/core/git.ts"
import { sh } from "@makina/core/test/execution.ts"
import {
  failRoleInterruptAfterLanding,
  INTEGRATION_WORKTREE_PATH,
  lastBaseSubject,
  MERGE_COMMIT_PARENTS_LINE_FIELDS,
  PLAN_SLUG,
} from "./factoryE2eConflictHelpers.ts"
import { registerFactoryE2eHooks } from "./factoryE2eFixtures.ts"
import { harness } from "./factoryE2eHarness.ts"
import { ACCEPT, DEVELOP } from "./factoryE2eScripts.ts"

registerFactoryE2eHooks()

/** The tool's name in any case: no landing commit is signed with it. */
const NAMES_THE_TOOL = /makina/iu

/** The log line of a task stopped beside a real role cleanup failure. */
const TASK_STOP_WITH_FAILURE =
  /task add-negate-function: stopped at review — stop requested from the dashboard; concurrent failure: cannot confirm interruption of a role session: host session store unavailable$/u

test("a role session interrupted by a dashboard stop after a landing reports only the stop cause", async () => {
  const h = await harness(
    "landed-role-stop",
    "true",
    {
      develop: DEVELOP,
      review: ACCEPT,
    },
    { secondTask: true },
  )
  const failed = failRoleInterruptAfterLanding(
    h,
    () => new DOMException("role interruption aborted by the stop", "AbortError"),
  )
  const report = await h.run()
  expect(failed()).toBe(true)
  expect(report).toStartWith("stopped safely: 1/2 task(s) landed")
  // Worker-pool rejections that are all stop fallout never read as a concurrent failure.
  expect(report).not.toContain("concurrent failure")
  const checkpoint = await loadCheckpoint(h.root, "0001-add-math-module")
  expect(checkpoint?.phase).toBe("stopped")
  expect(checkpoint?.stopReason).toBe("stop requested from the dashboard")
})

test("a real role cleanup failure beside a dashboard stop is still named as a concurrent failure of its task", async () => {
  const h = await harness(
    "landed-role-failure",
    "true",
    {
      develop: DEVELOP,
      review: ACCEPT,
    },
    { secondTask: true },
  )
  const failed = failRoleInterruptAfterLanding(h, () => new Error("host session store unavailable"))
  const report = await h.run()
  expect(failed()).toBe(true)
  const checkpoint = await loadCheckpoint(h.root, "0001-add-math-module")
  expect(checkpoint?.phase).toBe("stopped")
  expect(checkpoint?.stopReason).toBe("stop requested from the dashboard")
  expect(report).toContain(`reason: ${checkpoint?.stopReason};`)
  // The interrupted task's own stop names the real failure beside the stop cause.
  expect(h.logs).toContainEqual(expect.stringMatching(TASK_STOP_WITH_FAILURE))
})

test("a squash landing never commits force-staged local settings the plan did not change", async () => {
  const h = await harness(
    "settings-squash",
    "true",
    {
      develop: DEVELOP,
      review: ACCEPT,
    },
    { secondTask: true },
  )
  const settings =
    'base_branch = "main"\nconcurrency = 2\n[[gates]]\nname = "unit"\nscope = "task"\ncommand = "git diff --check"\n'
  await writeFile(join(h.root, ".makina", "factory.toml"), settings)
  await gitOk(h.root, ["add", "-f", "--", ".makina/factory.toml"])
  expect(await h.run()).toStartWith("completed:")
  const landed = await gitOk(h.root, ["show", "--name-only", "--format=%s", "HEAD"])
  expect(landed).toStartWith("chore: land plan 0001-add-math-module")
  expect(landed).toContain("src/mathmod.ts")
  // The commit says what it holds and credits no tool.
  const message = await gitOk(h.root, ["log", "-1", "--format=%B"])
  expect(message).toContain(
    "Plan docs/plans/0001-add-math-module is complete: 2 task(s) landed, final plan gates passed on the combined tree.",
  )
  expect(message).not.toMatch(NAMES_THE_TOOL)
  expect(landed).not.toContain(".makina/factory.toml")
  expect(await gitOk(h.root, ["ls-files", "--", ".makina/factory.toml"])).toBe("")
  expect(await Bun.file(join(h.root, ".makina/factory.toml")).text()).toBe(settings)
})

test("a merge landing records the plan branch history in a merge commit", async () => {
  const h = await harness(
    "merge-landing",
    "bun run checks/verify-mathmod.ts",
    {
      develop: DEVELOP,
      review: ACCEPT,
    },
    { secondTask: true },
  )
  h.config.landStrategy = "merge"
  const base = await gitOk(h.root, ["rev-parse", "HEAD"])
  const report = await h.run()
  expect(report).toStartWith("completed: plan 0001-add-math-module — 2/2 task(s) landed")
  expect(report).toContain("(merge)")
  const parents = (await gitOk(h.root, ["rev-list", "--parents", "-n", "1", "HEAD"]))
    .trim()
    .split(" ")
  // A true merge commit whose plan-branch parent is not already on the base line.
  expect(parents).toHaveLength(MERGE_COMMIT_PARENTS_LINE_FIELDS)
  const [, baseParent, planParent] = parents as [string, string, string]
  const isAncestor = async (ancestor: string, descendant: string): Promise<boolean> =>
    (await sh(h.root, `git merge-base --is-ancestor ${ancestor} ${descendant}`)).code === 0
  expect(await isAncestor(base.trim(), baseParent)).toBe(true)
  expect(await isAncestor(planParent, baseParent)).toBe(false)
  const message = await gitOk(h.root, ["log", "-1", "--format=%B"])
  expect(message).toStartWith("chore: merge plan 0001-add-math-module")
  // The plan branch's individual task landings remain reachable through the merge.
  const history = await gitOk(h.root, ["log", "--format=%s", `${base.trim()}..HEAD`])
  expect(history.split("\n").filter(Boolean).length).toBeGreaterThan(1)
  expect((await sh(h.root, "bun run checks/verify-mathmod.ts")).code).toBe(0)
  expect((await sh(h.root, "bun run checks/verify-mathops.ts")).code).toBe(0)
  expect((await sh(h.root, "git status --porcelain")).output.trim()).toBe("")
  expect((await sh(h.root, "git branch --list 'plan/*' 'makina/*'")).output.trim()).toBe("")
  expect((await loadCheckpoint(h.root, "0001-add-math-module"))?.phase).toBe("landed")
  const board = await Bun.file(join(h.root, "docs/plans/STATUS.md")).text()
  expect(board).toContain("| 2/2 |")
})

test("a plan branch that moves after the final plan gates is refused before completion records or landing", async () => {
  const h = await harness("moved-after-acceptance", "true", {
    develop: DEVELOP,
    review: ACCEPT,
  })
  const integration = join(h.root, INTEGRATION_WORKTREE_PATH)
  const record = h.logs.push.bind(h.logs)
  let accepted = ""
  h.logs.push = (...lines: string[]): number => {
    if (
      lines.some((line) =>
        line.includes("final plan gates passed on the combined tree; landing the plan"),
      )
    ) {
      accepted = execFileSync("git", ["rev-parse", "HEAD"], { cwd: integration }).toString().trim()
      execFileSync("git", ["commit", "-q", "--allow-empty", "-m", "chore: unreviewed commit"], {
        cwd: integration,
      })
    }
    return record(...lines)
  }
  const failure = await h.run().then(
    () => undefined,
    (thrown: unknown) => thrown,
  )
  expect(failure).toBeInstanceOf(Error)
  expect((failure as Error).message).toContain(
    `not the accepted ${shortOid(accepted)}; refusing to record completion; the plan branch is preserved and nothing was landed`,
  )
  expect((await loadCheckpoint(h.root, PLAN_SLUG))?.phase).toBe("failed")
  expect(await gitOk(integration, ["log", "--format=%s"])).not.toContain("chore: record completion")
  expect(await lastBaseSubject(h.root)).not.toStartWith("chore: land plan")
})

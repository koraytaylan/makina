import { expect, spyOn, test } from "bun:test"
import { writeFile } from "node:fs/promises"
import { join } from "node:path"
import { loadCheckpoint } from "@makina/core/checkpoint.ts"
import { migrateLocalSettings } from "@makina/core/factoryLocalSettings.ts"
import { pathPresent } from "@makina/core/fsPath.ts"
import { gitOk, shortOid } from "@makina/core/git.ts"
import { revParse } from "@makina/core/gitRepository.ts"
import { recoverFactoryRun } from "@makina/core/recover.ts"
import { sh } from "@makina/core/test/execution.ts"
import { dependencyHarness } from "./factoryE2eDependencyHelpers.ts"
import {
  FACTORY_TEST_TIMEOUT_MS,
  PLAN_RECORD_PATH,
  RUN_LOG,
  registerFactoryE2eHooks,
} from "./factoryE2eFixtures.ts"
import { harness } from "./factoryE2eHarness.ts"
import { ACCEPT, DEVELOP } from "./factoryE2eScripts.ts"

registerFactoryE2eHooks()

test(
  "refuses to start when a declared dependency has no plan directory",
  async () => {
    const h = await dependencyHarness("missing", "0099-nope")
    const report = await h.run()
    expect(report).toStartWith("refused:")
    expect(report).toContain("depends on 0099-nope")
    expect(report).toContain("no plan directory at docs/plans/0099-nope")
    // Nothing ran and no worktree was created.
    expect(h.api.prompts).toHaveLength(0)
    expect(
      await pathPresent(join(h.root, ".makina", "factory", "0001-add-math-module", "wt")),
    ).toBe(false)
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "starts when the dependency is completed in both STATUS.md and the roll-up row",
  async () => {
    const h = await dependencyHarness("satisfied", "0002-base")
    const report = await h.run()
    expect(report).toStartWith("completed:")
    expect(
      h.api.prompts.filter((text) => text.startsWith("You are the factory developer")),
    ).toHaveLength(2)
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "refuses when the two completion records disagree",
  async () => {
    const h = await dependencyHarness("unaligned", "0002-base")
    // Overwrite the roll-up row so the board says planned while STATUS.md says completed.
    await writeFile(
      join(h.root, "docs", "plans", "STATUS.md"),
      "# Plans — roll-up board\n\n| Plan | Title | Status | Tasks | Outcome | Status doc |\n|---|---|---|---|---|---|\n| 0001 | Add math | 📋 Planned | 0/2 | outcome | [status](0001-add-math-module/STATUS.md) |\n| 0002 | Base | 📋 Planned | 0/1 | pending | [status](0002-base/STATUS.md) |\n",
    )
    await sh(
      h.root,
      "git add docs/plans/STATUS.md && git commit -qm 'chore: mark dependency incomplete'",
    )
    const report = await h.run()
    expect(report).toStartWith("refused:")
    expect(report).toContain("0002-base is unaligned")
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test("preflight refuses an uncommitted plan record without changing files, index, or history, whatever else the person has changed", async () => {
  const h = await harness("dirty", "true", {
    develop: DEVELOP,
    review: ACCEPT,
  })
  const before = (await sh(h.root, "git rev-parse HEAD")).output.trim()
  await writeFile(join(h.root, "README.md"), "user's unfinished changes\n")
  await writeFile(join(h.root, "untracked.txt"), "user data\n")
  await writeFile(join(h.root, PLAN_RECORD_PATH, "notes.md"), "an uncommitted record\n")
  await sh(h.root, "git add README.md")
  const status = (await sh(h.root, "git status --porcelain")).output
  expect(await h.run()).toContain(
    `refused: the plan records under docs/plans have uncommitted changes in ${h.root} (${PLAN_RECORD_PATH}/notes.md)`,
  )
  expect((await sh(h.root, "git rev-parse HEAD")).output.trim()).toBe(before)
  expect((await sh(h.root, "git status --porcelain")).output).toBe(status)
  expect(await pathPresent(join(h.root, ".gitignore"))).toBe(false)
  expect(h.api.prompts).toEqual([])
})

test("a squash index that drifts from the plan branch refuses to land and keeps the plan branch", async () => {
  const h = await harness("squash-index-drift", "true", {
    develop: DEVELOP,
    review: ACCEPT,
  })
  const gitModule = await import("@makina/core/git.ts")
  const original = gitModule.gitOk
  let squashes = 0
  const squashDirectories: string[] = []
  // Simulate a stray `git add` in the landing checkout between the squash and its commit.
  const stub = spyOn(gitModule, "gitOk").mockImplementation(async (cwd, args, options) => {
    const result = await original(cwd, args, options)
    // The host's hook-free landing prefixes its own config, so match the subcommand anywhere.
    if (args.includes("merge") && args.includes("--squash")) {
      squashes += 1
      squashDirectories.push(cwd)
      await writeFile(join(cwd, "stray-staged.txt"), "not part of the plan\n")
      await original(cwd, ["add", "--", "stray-staged.txt"])
    }
    return result
  })
  let report: string
  try {
    report = await h.run().catch((error: unknown) => String(error))
  } finally {
    stub.mockRestore()
  }
  expect(squashes).toBe(1)
  expect(report).toContain(
    "the squash index does not match the plan branch; unexpected staged path(s): stray-staged.txt — nothing was landed and the plan branch is preserved",
  )
  const checkpoint = await loadCheckpoint(h.root, "0001-add-math-module")
  if (!checkpoint) {
    throw new Error("missing fixture checkpoint")
  }
  expect(checkpoint.phase).toBe("failed")
  // Nothing was committed on the base, and the unlanded plan branch survives.
  expect(await revParse(h.root, "HEAD")).toBe(checkpoint.base)
  expect(await gitOk(h.root, ["branch", "--list", checkpoint.planBranch])).toContain(
    checkpoint.planBranch,
  )
  // The stray path was staged in the landing checkout, never in the person's.
  expect(squashDirectories).not.toContain(h.root)
  expect(await gitOk(h.root, ["diff", "--cached", "--name-only"])).toBe("")
  expect(await gitOk(h.root, ["status", "--porcelain"])).toBe("")
})

test("a run attaches its integration checkout to an existing plan branch built on its base", async () => {
  const h = await harness("existing-plan-branch", "true", {
    develop: DEVELOP,
    review: ACCEPT,
  })
  // Settle the local-settings migration first, so the pinned base is the branch's own fork point.
  await migrateLocalSettings(h.root)
  await gitOk(h.root, ["branch", "plan/0001-add-math-module", "main"])
  expect(await h.run()).toStartWith("completed: plan 0001-add-math-module")
  expect(h.logs).toContain(
    `${RUN_LOG}resumed: attached integration worktree to existing plan/0001-add-math-module`,
  )
  expect(h.logs.some((line) => line.startsWith(`${RUN_LOG}registered: `))).toBe(false)
})

test("an existing plan branch that is not built on the pinned base is refused before any spend", async () => {
  const h = await harness("stale-plan-branch", "true", {
    develop: DEVELOP,
    review: ACCEPT,
  })
  // The base moves on after this leftover branch forked.
  await migrateLocalSettings(h.root)
  await gitOk(h.root, ["branch", "plan/0001-add-math-module", "main"])
  const stale = await revParse(h.root, "plan/0001-add-math-module")
  await gitOk(h.root, ["commit", "-q", "--allow-empty", "-m", "chore: the base moves on"])
  const report = await h.run().catch((error: unknown) => String(error))
  const checkpoint = await loadCheckpoint(h.root, "0001-add-math-module")
  if (!checkpoint) {
    throw new Error("missing fixture checkpoint")
  }
  expect(checkpoint.base).not.toBe(stale)
  expect(report).toContain(
    `refused: existing plan branch plan/0001-add-math-module does not descend from the run's pinned base ${shortOid(checkpoint.base)}`,
  )
  expect(h.api.created).toEqual([])
  expect(await revParse(h.root, "plan/0001-add-math-module")).toBe(stale)
  expect(checkpoint.phase).toBe("failed")
  expect(await pathPresent(checkpoint.integrationWorktree)).toBe(false)
  // A resume meets the same ancestry refusal rather than a missing checkout.
  const resumed = await h.run().catch((error: unknown) => String(error))
  expect(resumed).toContain(
    `refused: existing plan branch plan/0001-add-math-module does not descend from the run's pinned base ${shortOid(checkpoint.base)}`,
  )
  expect(resumed).not.toContain("checkout is missing")
  expect(h.api.created).toEqual([])
  // Stopped-run recovery advances the preserved plan branch onto the pinned base,
  // after which the run completes normally.
  await recoverFactoryRun(h.root, "0001-add-math-module")
  await gitOk(h.root, ["merge-base", "--is-ancestor", checkpoint.base, "plan/0001-add-math-module"])
  expect(await h.run()).toStartWith("completed: plan 0001-add-math-module")
})

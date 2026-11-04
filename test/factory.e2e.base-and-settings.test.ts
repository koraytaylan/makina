import { expect, spyOn, test } from "bun:test"
import { writeFile } from "node:fs/promises"
import { join } from "node:path"
import { loadCheckpoint } from "../src/checkpoint.ts"
import { migrateLocalSettings } from "../src/factoryLocalSettings.ts"
import { pathPresent } from "../src/fsPath.ts"
import { gitOk } from "../src/git.ts"
import { revParse } from "../src/gitRepository.ts"
import { sh } from "./execution.ts"
import {
  FACTORY_TEST_TIMEOUT_MS,
  registerFactoryE2eHooks,
  repoModule,
} from "./factoryE2eFixtures.ts"
import { harness } from "./factoryE2eHarness.ts"
import { ACCEPT, DEVELOP, verdictReply } from "./factoryE2eScripts.ts"

registerFactoryE2eHooks()

test("a base that moves after the run pins it refuses plan-branch creation before any spend", async () => {
  const h = await harness("moved-base-race", "true", {
    develop: DEVELOP,
    review: ACCEPT,
    integration: ACCEPT,
  })
  const original = repoModule.branchHead
  const checkpointFile = join(h.root, ".makina", "factory", "0001-add-math-module", "state.json")
  let advanced = false
  // Once the fresh checkpoint has pinned the base, a concurrent commit moves the branch.
  const stub = spyOn(repoModule, "branchHead").mockImplementation(async (cwd, ref) => {
    if (!advanced && cwd === h.root && ref === "main" && (await pathPresent(checkpointFile))) {
      advanced = true
      await writeFile(join(h.root, "docs", "base-advance.md"), "unrelated base work\n")
      await gitOk(h.root, ["add", "docs/base-advance.md"])
      await gitOk(h.root, ["commit", "-qm", "docs: advance the base"])
    }
    return original(cwd, ref)
  })
  try {
    const rejection = await h.run().then(
      () => undefined,
      (thrown: unknown) => thrown,
    )
    expect(advanced).toBe(true)
    expect(rejection).toBeInstanceOf(Error)
    expect((rejection as Error).message).toContain(
      "the saved base moved, so stopped-run recovery is required",
    )
  } finally {
    stub.mockRestore()
  }
  expect(h.api.prompts).toEqual([])
  expect(await gitOk(h.root, ["branch", "--list", "plan/0001-add-math-module"])).toBe("")
  expect((await loadCheckpoint(h.root, "0001-add-math-module"))?.phase).toBe("failed")
})

test(
  "a same-named annotated tag never stands in for the base branch the run pins and rechecks",
  async () => {
    const h = await harness("tag-shadowed-base", "true", {
      develop: DEVELOP,
      review: ACCEPT,
      integration: ACCEPT,
    })
    // Settle the local-settings migration first so the run adds no base commit.
    await migrateLocalSettings(h.root)
    await writeFile(join(h.root, "docs", "base-advance.md"), "base work after the tag\n")
    await gitOk(h.root, ["add", "docs/base-advance.md"])
    await gitOk(h.root, ["commit", "-qm", "docs: advance the base past the tag"])
    await gitOk(h.root, ["tag", "-a", "main", "-m", "shadowing tag", "HEAD~1"])
    const branchCommit = await revParse(h.root, "refs/heads/main")
    const tagObject = await revParse(h.root, "refs/tags/main")
    const taggedCommit = await revParse(h.root, "refs/tags/main^{commit}")
    expect(taggedCommit).not.toBe(branchCommit)
    expect(tagObject).not.toBe(taggedCommit)
    // The fresh run pins the branch and its pre-fork recheck compares against
    // the branch too, so neither resolves to the tag or its commit.
    expect(await h.run()).toStartWith("completed:")
    const checkpoint = await loadCheckpoint(h.root, "0001-add-math-module")
    expect(checkpoint?.base).toBe(branchCommit)
    expect(checkpoint?.phase).toBe("landed")
    expect(await revParse(h.root, "refs/tags/main")).toBe(tagObject)
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test("a plan branch forks from the pinned base even if the base branch moves as it is created", async () => {
  const h = await harness("pinned-plan-fork", "true", {
    develop: DEVELOP,
    review: ACCEPT,
    integration: ACCEPT,
  })
  const gitModule = await import("../src/git.ts")
  const original = gitModule.gitOk
  let advance = ""
  const stub = spyOn(gitModule, "gitOk").mockImplementation(async (cwd, args, options) => {
    if (
      !advance &&
      cwd === h.root &&
      args.includes("plan/0001-add-math-module") &&
      args[0] === "worktree"
    ) {
      await writeFile(join(h.root, "docs", "base-advance.md"), "unrelated base work\n")
      await original(h.root, ["add", "docs/base-advance.md"])
      await original(h.root, ["commit", "-qm", "docs: advance the base"])
      advance = await revParse(h.root, "main")
    }
    return original(cwd, args, options)
  })
  try {
    // Landing still refuses the moved base; the plan branch must not have absorbed it.
    await h.run().catch(() => undefined)
  } finally {
    stub.mockRestore()
  }
  const saved = (await loadCheckpoint(h.root, "0001-add-math-module"))?.base
  expect(advance).not.toBe("")
  expect(advance).not.toBe(saved)
  expect(
    (await sh(h.root, `git merge-base --is-ancestor ${advance} plan/0001-add-math-module`)).code,
  ).not.toBe(0)
  expect(
    (await sh(h.root, `git merge-base --is-ancestor ${saved} plan/0001-add-math-module`)).code,
  ).toBe(0)
})

test("local factory settings are untracked and ignored instead of failing the run", async () => {
  const h = await harness("local-settings", "true", {
    develop: DEVELOP,
    review: ACCEPT,
    integration: ACCEPT,
  })
  await writeFile(
    join(h.root, ".makina", "factory.toml"),
    'base_branch = "main"\nconcurrency = 2\n[[gates]]\nname = "unit"\nscope = "task"\ncommand = "git diff --check"\n',
  )
  expect(await h.run()).toStartWith("completed: plan 0001-add-math-module")
  expect(await gitOk(h.root, ["ls-files", "--", ".makina/factory.toml"])).toBe("")
  expect((await gitOk(h.root, ["check-ignore", ".makina/factory.toml"])).trim()).toContain(
    ".makina/factory.toml",
  )
  expect(await Bun.file(join(h.root, ".makina/factory.toml")).text()).toContain("concurrency = 2")
})

test("integration-only retries resume landed tasks and completed runs stay closed", async () => {
  const h = await harness("integration-resume", "true", {
    develop: DEVELOP,
    review: ACCEPT,
    integration: ({ ordinal }) => {
      let choice12: "ACCEPT" | "REJECT"
      if (ordinal === 1) {
        choice12 = "REJECT"
      } else {
        choice12 = "ACCEPT"
      }
      return verdictReply(choice12)
    },
    integrationFix: () => "fixed",
  })
  h.config.integrationReviewIterations = 1
  expect(await h.run()).toStartWith("failed: integration review")
  expect(await h.run()).toStartWith("completed:")
  const developed = h.api.prompts.filter((prompt) =>
    prompt.startsWith("You are the factory developer"),
  )
  expect(developed).toHaveLength(2)
  const completedPlan = await Bun.file(
    join(h.root, "docs/plans/0001-add-math-module/PLAN.md"),
  ).text()
  expect(completedPlan).toContain("status: completed")
  expect(await h.run()).toContain("already landed")
  expect(
    (await sh(h.root, "git worktree list --porcelain | grep -c '^worktree '")).output.trim(),
  ).toBe("1")
})

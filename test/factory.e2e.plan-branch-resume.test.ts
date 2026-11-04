import { expect, spyOn, test } from "bun:test"
import { readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { loadCheckpoint } from "../src/checkpoint.ts"
import { migrateLocalSettings } from "../src/factoryLocalSettings.ts"
import { pathPresent } from "../src/fsPath.ts"
import { gitOk, shortOid } from "../src/git.ts"
import { revParse } from "../src/gitRepository.ts"
import { sh } from "./execution.ts"
import {
  FACTORY_TEST_TIMEOUT_MS,
  RUN_LOG,
  registerFactoryE2eHooks,
  statusModule,
} from "./factoryE2eFixtures.ts"
import { harness } from "./factoryE2eHarness.ts"
import { ACCEPT, crashOnLandingSave, DEVELOP, verdictReply } from "./factoryE2eScripts.ts"

registerFactoryE2eHooks()

test(
  "a resume adopts a landing recorded on the plan branch before its checkpoint save crashed",
  async () => {
    const slug = "0001-add-math-module"
    const id = "add-math-functions"
    const h = await harness("landing-checkpoint-crash", "true", {
      develop: DEVELOP,
      review: ACCEPT,
      integration: ACCEPT,
    })
    const crash = crashOnLandingSave(id)
    try {
      await h.run().catch((error: unknown) => String(error))
    } finally {
      crash.save.mockRestore()
    }
    expect(crash.crashed()).toBe(true)
    const interrupted = await loadCheckpoint(h.root, slug)
    if (!interrupted) {
      throw new Error("missing fixture checkpoint")
    }
    expect(interrupted.tasks[id].stage).not.toBe("done")
    const { branch } = interrupted.tasks[id]
    if (!branch) {
      throw new Error("missing saved task branch")
    }
    const landed = await revParse(h.root, branch)
    const packet = await gitOk(h.root, [
      "show",
      `${interrupted.planBranch}:${interrupted.planDir}/tasks/0101-${id}.md`,
    ])
    expect(packet).toContain(landed)
    const sessionsBefore = h.api.created.length
    expect(await h.run()).toStartWith(`completed: plan ${slug}`)
    const resumed = await loadCheckpoint(h.root, slug)
    expect(resumed?.tasks[id]).toMatchObject({ stage: "done", landingOid: landed })
    expect(h.logs).toContain(
      `${RUN_LOG}task ${id}: adopted landing ${shortOid(landed)} recorded on ${interrupted.planBranch} before its checkpoint save`,
    )
    // The adopted task is neither redeveloped nor relanded.
    expect(
      h.api.created
        .slice(sessionsBefore)
        .some((entry) => String(entry.title).includes("0101-add-math-functions")),
    ).toBe(false)
    // The adopted landing's checkout and branch are cleaned up as a normal landing's are.
    expect(await pathPresent(interrupted.tasks[id].worktree)).toBe(false)
    expect((await gitOk(h.root, ["branch", "--list", branch])).trim()).toBe("")
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test("an attached plan checkout that is not built on the pinned base is refused before any spend", async () => {
  const h = await harness("stale-attached-plan-checkout", "true", {
    develop: DEVELOP,
    review: ACCEPT,
    integration: ACCEPT,
  })
  await migrateLocalSettings(h.root)
  await writeFile(join(h.root, ".gitignore"), ".makina/factory/\n")
  await sh(h.root, "git add .gitignore && git commit -qm 'chore: ignore factory state'")
  await gitOk(h.root, ["branch", "plan/0001-add-math-module", "main"])
  const stale = await revParse(h.root, "plan/0001-add-math-module")
  // The base moves on after the attached plan checkout forked.
  await gitOk(h.root, ["commit", "-q", "--allow-empty", "-m", "chore: the base moves on"])
  const attached = join(h.root, ".makina", "factory", "0001-add-math-module", "wt", "plan")
  await gitOk(h.root, ["worktree", "add", "-q", attached, "plan/0001-add-math-module"])
  const report = await h.run().catch((error: unknown) => String(error))
  const checkpoint = await loadCheckpoint(h.root, "0001-add-math-module")
  if (!checkpoint) {
    throw new Error("missing fixture checkpoint")
  }
  expect(checkpoint.base).not.toBe(stale)
  expect(report).toContain(
    `refused: integration checkout ${attached} on plan/0001-add-math-module does not descend from the run's pinned base ${shortOid(checkpoint.base)}`,
  )
  expect(h.api.created).toEqual([])
  expect(await revParse(h.root, "plan/0001-add-math-module")).toBe(stale)
})

test("a leftover plan branch without a checkpoint defers the settings migration instead of moving the base", async () => {
  const h = await harness("settings-leftover-branch", "true", {
    develop: DEVELOP,
    review: ACCEPT,
    integration: ACCEPT,
  })
  const base = await revParse(h.root, "main")
  // No checkpoint exists, but a run branch does, so the base must not move before the run.
  await gitOk(h.root, ["branch", "plan/0001-add-math-module", "main"])
  expect(await h.run()).toStartWith("completed: plan 0001-add-math-module")
  expect(h.logs).toContain(
    `${RUN_LOG}resumed: attached integration worktree to existing plan/0001-add-math-module`,
  )
  expect((await loadCheckpoint(h.root, "0001-add-math-module"))?.base).toBe(base)
  const subjects = (await gitOk(h.root, ["log", "--format=%s", `${base}..main`]))
    .split("\n")
    .filter(Boolean)
  // The landing builds on the untouched base; the migration follows it, after landing.
  expect(subjects).toEqual([
    "chore: ignore makina factory settings",
    "chore: land plan 0001-add-math-module",
  ])
})

test("the local settings migration never commits or rewrites a dirty base checkout", async () => {
  const h = await harness("settings-dirty-base", "true", {
    develop: DEVELOP,
    review: ACCEPT,
    integration: ACCEPT,
  })
  const base = await revParse(h.root, "main")
  const ignore = await readFile(join(h.root, ".gitignore"), "utf8").catch(() => undefined)
  await writeFile(join(h.root, "user-staged.txt"), "user work\n")
  await gitOk(h.root, ["add", "--", "user-staged.txt"])
  expect(await migrateLocalSettings(h.root)).toBe(false)
  expect(await revParse(h.root, "main")).toBe(base)
  expect(await readFile(join(h.root, ".gitignore"), "utf8").catch(() => undefined)).toBe(ignore)
  expect((await gitOk(h.root, ["diff", "--cached", "--name-only"])).trim()).toBe("user-staged.txt")
  // A path staged after the clean-tree check is never swept into the migration commit.
  const clean = spyOn(statusModule, "statusClean").mockResolvedValueOnce(true)
  try {
    await expect(migrateLocalSettings(h.root)).rejects.toThrow(
      "refusing to commit the local settings migration: unexpected staged path(s): user-staged.txt",
    )
  } finally {
    clean.mockRestore()
  }
  expect(await revParse(h.root, "main")).toBe(base)
})

test("a failure after a plain integration ACCEPT names the accepted round as the last action", async () => {
  const h = await harness("accepted-then-dirty-base", "true", {
    develop: DEVELOP,
    review: ACCEPT,
    integration: async () => {
      // The base checkout gains user work while the integration review runs.
      await writeFile(join(h.root, "user-work.txt"), "user work\n")
      return verdictReply("ACCEPT")
    },
  })
  const report = await h.run().catch((error: unknown) => String(error))
  const checkpoint = await loadCheckpoint(h.root, "0001-add-math-module")
  const head = checkpoint?.integration?.reviewedHead
  if (!head) {
    throw new Error("missing reviewed integration head")
  }
  const accepted = `round 1: independent review accepted ${shortOid(head)}`
  expect(checkpoint?.integration?.lastDetail).toBe(accepted)
  expect(report).toContain("has uncommitted changes")
  expect(report).toContain(`; last action: ${accepted}`)
})

test("a resumed run never moves its base to migrate local settings", async () => {
  const h = await harness("settings-resume", "true", {
    develop: DEVELOP,
    review: ACCEPT,
    integration: () => verdictReply("REJECT", [{ title: "still open", severity: "major" }]),
    integrationFix: () => "No edits.",
  })
  h.config.integrationReviewIterations = 1
  expect(await h.run()).toStartWith("failed: integration review")
  const base = await revParse(h.root, "main")
  await writeFile(
    join(h.root, ".makina", "factory.toml"),
    'base_branch = "main"\nconcurrency = 2\n[[gates]]\nname = "unit"\nscope = "task"\ncommand = "git diff --check"\n',
  )
  await gitOk(h.root, ["add", "-f", "--", ".makina/factory.toml"])
  const report = await h.run()
  expect(report).toStartWith("failed: integration review")
  expect(report).not.toContain("cannot resume safely")
  expect(await revParse(h.root, "main")).toBe(base)
})

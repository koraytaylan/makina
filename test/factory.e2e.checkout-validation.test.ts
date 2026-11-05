import { expect, test } from "bun:test"
import { writeFile } from "node:fs/promises"
import { join } from "node:path"
import {
  integrationWorktreePath,
  loadCheckpoint,
  planBranchName,
  saveCheckpoint,
} from "../src/checkpoint.ts"
import type { Checkpoint } from "../src/checkpointTypes.ts"
import { revParse } from "../src/gitRepository.ts"
import { sh } from "./execution.ts"
import { FACTORY_TEST_TIMEOUT_MS, registerFactoryE2eHooks } from "./factoryE2eFixtures.ts"
import { harness } from "./factoryE2eHarness.ts"
import { preflightStarted } from "./factoryE2eRunHelpers.ts"
import { ACCEPT, DEVELOP } from "./factoryE2eScripts.ts"

registerFactoryE2eHooks()

test("an unset role without a selected parent model refuses before Git writes or spawning", async () => {
  const h = await harness("no-selection", "true", {
    develop: DEVELOP,
    review: ACCEPT,
    integration: ACCEPT,
  })
  h.api.parentModel = undefined
  const before = (await sh(h.root, "git rev-parse HEAD")).output
  await expect(h.run()).rejects.toThrow("select a model")
  expect(h.api.created).toEqual([])
  expect((await sh(h.root, "git rev-parse HEAD")).output).toBe(before)
  expect((await sh(h.root, "git status --porcelain")).output.trim()).toBe("")
})

test("a task id naming the integration checkout is refused before any Git write or spawn", async () => {
  const h = await harness(
    "reserved-task-id",
    "true",
    { develop: DEVELOP, review: ACCEPT, integration: ACCEPT },
    {
      editPlan: (plan) => {
        const [first] = plan.tasks
        if (first) {
          first.id = "plan"
        }
      },
    },
  )
  const before = (await sh(h.root, "git rev-parse HEAD")).output
  const report = await h.run()
  expect(report).toBe(
    'refused: task 0101-add-math-functions uses the reserved id "plan", which names the run\'s integration checkout; rename the task id before implementation',
  )
  expect(preflightStarted(h.api)).toBe(false)
  expect(h.api.created).toEqual([])
  expect((await sh(h.root, "git rev-parse HEAD")).output).toBe(before)
  expect((await sh(h.root, "git branch --list 'plan/*' 'makina/*'")).output.trim()).toBe("")
})

test(
  "a task checkout path on another branch fails the task instead of committing there",
  async () => {
    const h = await harness("stray-task-checkout", "true", {
      develop: DEVELOP,
      review: ACCEPT,
      integration: ACCEPT,
    })
    await writeFile(join(h.root, ".gitignore"), ".makina/factory/\n")
    await sh(h.root, "git add .gitignore && git commit -qm 'chore: ignore factory state'")
    const stray = join(
      h.root,
      ".makina",
      "factory",
      "0001-add-math-module",
      "wt",
      "add-math-functions",
    )
    await sh(h.root, `git worktree add -q -b stray '${stray}'`)
    const strayHead = (await sh(h.root, "git rev-parse stray")).output.trim()
    const report = await h.run().catch((error: unknown) => String(error))
    expect(report).toContain(
      `refused: task add-math-functions checkout ${stray} is on branch stray, not its owned branch makina/0001-add-math-module/add-math-functions; refusing to resume the task; stopped-run recovery is required before the run can continue`,
    )
    // Nothing was claimed or committed on the foreign branch.
    expect((await sh(h.root, "git rev-parse stray")).output.trim()).toBe(strayHead)
    expect(h.api.created.some((entry) => String(entry.title).startsWith("Developer:"))).toBe(false)
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test("an integration checkout path on another branch refuses the run before any task work", async () => {
  const h = await harness("stray-integration-checkout", "true", {
    develop: DEVELOP,
    review: ACCEPT,
    integration: ACCEPT,
  })
  await writeFile(join(h.root, ".gitignore"), ".makina/factory/\n")
  await sh(h.root, "git add .gitignore && git commit -qm 'chore: ignore factory state'")
  const stray = join(h.root, ".makina", "factory", "0001-add-math-module", "wt", "plan")
  await sh(h.root, `git worktree add -q -b stray-plan '${stray}'`)
  const strayHead = (await sh(h.root, "git rev-parse stray-plan")).output.trim()
  await expect(h.run()).rejects.toThrow(
    `refused: integration checkout ${stray} is on branch stray-plan, not its owned branch plan/0001-add-math-module; refusing to resume the run`,
  )
  expect((await sh(h.root, "git rev-parse stray-plan")).output.trim()).toBe(strayHead)
  expect(h.api.created.some((entry) => String(entry.title).startsWith("Developer:"))).toBe(false)
})

for (const [field, value, refusal] of [
  [
    "planDir",
    "docs/plans/0002-other-plan",
    "refused: saved integration checkout is outside factory ownership",
  ],
  [
    "baseBranch",
    "release",
    "refused: Implementation cannot resume safely for 0001-add-math-module; repair its saved run first",
  ],
  [
    "planBranch",
    "plan/0002-other-plan",
    "refused: saved integration checkout is outside factory ownership",
  ],
  [
    "integrationWorktree",
    "/nonexistent/other-plan/wt/plan",
    "refused: saved integration checkout is outside factory ownership",
  ],
] as const) {
  test(`a saved checkpoint whose ${field} differs refuses the resume before any task work`, async () => {
    const h = await harness(`checkpoint-${field}`, "true", {
      develop: DEVELOP,
      review: ACCEPT,
      integration: ACCEPT,
    })
    const slug = "0001-add-math-module"
    // Every ownership field matches this run except the one under test.
    const saved: Checkpoint = {
      slug,
      planDir: "docs/plans/0001-add-math-module",
      baseBranch: "main",
      base: await revParse(h.root, "HEAD"),
      phase: "registered",
      planBranch: planBranchName(slug),
      integrationWorktree: integrationWorktreePath(h.root, slug),
      startedAt: 0,
      updatedAt: 0,
      tasks: {},
      [field]: value,
    }
    await saveCheckpoint(h.root, saved)
    // One refusal, worded once, before any role session or checkpoint write.
    expect(await h.run()).toBe(refusal)
    expect(h.api.created).toEqual([])
    expect(await loadCheckpoint(h.root, slug)).toEqual(saved)
  })
}

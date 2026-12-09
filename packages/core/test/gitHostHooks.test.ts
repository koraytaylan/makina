/** No Git process the host starts runs a repository hook, whatever the command. */
import { afterEach, expect, test } from "bun:test"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { checkoutState, restoreCheckout } from "../src/checkoutSnapshot.ts"
import { integrationWorktreePath, planBranchName } from "../src/checkpoint.ts"
import { migrateLocalSettings } from "../src/factoryLocalSettings.ts"
import type { FactoryDeps } from "../src/factoryTypes.ts"
import { registerIntegrationWorktree } from "../src/factoryWorktree.ts"
import { unlessMissing } from "../src/fsPath.ts"
import { gitOk } from "../src/git.ts"
import { mergeBranch } from "../src/gitMerge.ts"
import { revParse } from "../src/gitRepository.ts"
import { statusClean } from "../src/gitStatus.ts"
import { commitAll } from "../src/gitTree.ts"
import { noop } from "../src/noop.ts"
import { repairRunPlanRecord } from "../src/repair.ts"
import {
  EXECUTABLE_MODE,
  initTestRepository,
  removeFixtures,
  scratchDirectories,
} from "./execution.ts"
import { PLAN, fixture as planRecordFixture, roots } from "./runPlanRepairFixture.ts"

const scratch = scratchDirectories("makina-git-hooks-")

afterEach(() => removeFixtures(roots.splice(0)))

/** Hooks Git runs on a commit, a merge, a checkout and any ref update. */
const HOOKS = [
  "pre-commit",
  "prepare-commit-msg",
  "commit-msg",
  "post-commit",
  "pre-merge-commit",
  "post-merge",
  "post-checkout",
  "reference-transaction",
]

/** Relative, as husky's is, so Git reads the hooks of whichever checkout it runs in. */
const HOOKS_PATH = ".hooks"

const SLUG = "0001-hooks"

/**
 * Track a hooks directory in `root` and make it the repository's `core.hooksPath`: every hook
 * records its name in a file of the Git directory, outside every working tree, and exits with
 * `exitStatus`.
 * @returns A read of the names recorded so far, one per line.
 */
async function installHooks(root: string, exitStatus: number): Promise<() => Promise<string>> {
  const record = join(root, ".git", "hooks-ran")
  await mkdir(join(root, HOOKS_PATH))
  await Promise.all(
    HOOKS.map((hook) =>
      writeFile(
        join(root, HOOKS_PATH, hook),
        `#!/bin/sh\necho ${hook} >> '${record}'\nexit ${exitStatus}\n`,
        { mode: EXECUTABLE_MODE },
      ),
    ),
  )
  await commitAll(root, "test: track the hooks")
  await gitOk(root, ["config", "core.hooksPath", HOOKS_PATH])
  return () => unlessMissing(readFile(record, "utf8"), "")
}

/** A repository on `main` with a commit on `side` to merge, whose hooks pass. */
async function hookedRepository(): Promise<{ root: string; ran: () => Promise<string> }> {
  const root = join(await scratch(), "repository")
  await mkdir(root)
  await initTestRepository(root)
  await writeFile(join(root, "tracked.txt"), "base\n")
  await commitAll(root, "test: base")
  await gitOk(root, ["checkout", "-q", "-b", "side"])
  await writeFile(join(root, "side.txt"), "side\n")
  await commitAll(root, "test: side")
  await gitOk(root, ["checkout", "-q", "main"])
  return { root, ran: await installHooks(root, 0) }
}

test("a host commit runs no repository hook", async () => {
  const { root, ran } = await hookedRepository()
  await writeFile(join(root, "tracked.txt"), "changed\n")
  const head = await commitAll(root, "test: host commit")
  expect(await gitOk(root, ["show", `${head}:tracked.txt`])).toBe("changed\n")
  expect(await ran()).toBe("")
})

test("a host merge runs no repository hook", async () => {
  const { root, ran } = await hookedRepository()
  const side = await revParse(root, "side")
  expect(await mergeBranch(root, "side", "test: host merge")).toMatchObject({
    code: 0,
    conflicts: [],
  })
  expect(await revParse(root, "HEAD^2")).toBe(side)
  expect(await ran()).toBe("")
})

test("registering the plan checkout runs no repository hook, for a new plan branch or a kept one", async () => {
  const { root, ran } = await hookedRepository()
  const deps = { root, config: { baseBranch: "main" }, log: noop } as unknown as FactoryDeps
  const base = await revParse(root, "HEAD")
  const checkout = integrationWorktreePath(root, SLUG)
  await registerIntegrationWorktree(deps, planBranchName(SLUG), checkout, base)
  expect(await revParse(checkout, "HEAD")).toBe(base)
  await gitOk(root, ["worktree", "remove", checkout])
  await registerIntegrationWorktree(deps, planBranchName(SLUG), checkout, base)
  expect(await revParse(checkout, "HEAD")).toBe(base)
  expect(await ran()).toBe("")
})

test("restoring a checkout runs no repository hook", async () => {
  const { root, ran } = await hookedRepository()
  const before = await checkoutState(root)
  await writeFile(join(root, "tracked.txt"), "edited\n")
  await writeFile(join(root, "stray.txt"), "untracked\n")
  expect(await restoreCheckout(root, before, { allowDetached: false })).toBe(true)
  expect(await readFile(join(root, "tracked.txt"), "utf8")).toBe("base\n")
  expect(await ran()).toBe("")
})

test("a hook that rejects every commit does not fail the plan-record repair commit", async () => {
  const { root, checkpoint } = await planRecordFixture()
  await writeFile(join(root, PLAN.relPath, "ARCHITECTURE.md"), "corrupt architecture\n")
  await commitAll(root, "chore: fixture")
  const ran = await installHooks(root, 1)
  const repair = await repairRunPlanRecord(root, PLAN, checkpoint)
  expect(repair.commit).toBe(await revParse(root, "HEAD"))
  expect(await readFile(join(root, PLAN.relPath, "ARCHITECTURE.md"), "utf8")).toBe(
    "# Approved architecture\n",
  )
  expect(await ran()).toBe("")
})

test("a hook that rejects every commit does not fail the local settings migration commit", async () => {
  const root = join(await scratch(), "repository")
  await mkdir(root)
  await initTestRepository(root)
  await writeFile(join(root, "tracked.txt"), "base\n")
  await commitAll(root, "test: base")
  const ran = await installHooks(root, 1)
  expect(await migrateLocalSettings(root)).toBe(true)
  expect(await gitOk(root, ["log", "-1", "--format=%s"])).toBe(
    "chore: ignore makina factory settings\n",
  )
  expect(await statusClean(root)).toBe(true)
  expect(await ran()).toBe("")
})

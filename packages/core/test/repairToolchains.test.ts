import { expect, test } from "bun:test"
import { mkdir, symlink, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { planDirPath } from "../src/planPaths.ts"
import { repairToolchains } from "../src/repairToolchains.ts"
import { MAX_PLAN_RECORD_BYTES } from "../src/status.ts"
import { scratchDirectories, sh } from "./execution.ts"
import { within } from "./timing.ts"

const scratch = scratchDirectories("makina-repair-toolchains-")

/** Writes `docs/plans/<slug>/PLAN.md` in `root` with the given frontmatter lines. */
async function plan(root: string, slug: string, frontmatter: string): Promise<void> {
  const dir = planDirPath(root, slug)
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, "PLAN.md"), `---\n${frontmatter}\n---\n# Plan\n`)
}

test("a repair keeps the union of its targets' declared toolchains, each once, in first-declared order", async () => {
  const root = await scratch()
  await plan(root, "0001-a", "toolchains: [bun, git]")
  await plan(root, "0002-b", "toolchains: [git, cargo]")
  expect(await repairToolchains(root, ["0001-a", "0002-b"])).toEqual(["bun", "git", "cargo"])
})

test("a repair with a target that declares no toolchains, or none it can read, keeps every home toolchain", async () => {
  const root = await scratch()
  await plan(root, "0001-a", "toolchains: [bun, git]")
  await plan(root, "0002-b", "objective: older plan")
  await plan(root, "0003-c", "toolchains: not-a-list")
  expect(await repairToolchains(root, ["0001-a", "0002-b"])).toBeUndefined()
  expect(await repairToolchains(root, ["0001-a", "0003-c"])).toBeUndefined()
  expect(await repairToolchains(root, ["0001-a", "0009-missing"])).toBeUndefined()
  expect(await repairToolchains(root, [])).toBeUndefined()
})

test("a target whose PLAN.md is a FIFO is one the repair cannot read, never a read that waits for a writer", async () => {
  const root = await scratch()
  await plan(root, "0001-a", "toolchains: [bun, git]")
  await mkdir(planDirPath(root, "0002-b"), { recursive: true })
  expect((await sh(planDirPath(root, "0002-b"), "mkfifo PLAN.md")).code).toBe(0)
  expect(
    await within(repairToolchains(root, ["0001-a", "0002-b"]), "the toolchains read"),
  ).toBeUndefined()
})

test("a target whose PLAN.md is a symbolic link is not followed, so a file elsewhere names no toolchain", async () => {
  const root = await scratch()
  const elsewhere = await scratch()
  await plan(elsewhere, "0001-a", "toolchains: [cargo]")
  await mkdir(planDirPath(root, "0001-a"), { recursive: true })
  await symlink(
    join(planDirPath(elsewhere, "0001-a"), "PLAN.md"),
    join(planDirPath(root, "0001-a"), "PLAN.md"),
  )
  expect(await repairToolchains(root, ["0001-a"])).toBeUndefined()
})

test("a target whose PLAN.md is longer than the bound is one the repair cannot read", async () => {
  const root = await scratch()
  await plan(
    root,
    "0001-a",
    `toolchains: [cargo]\nobjective: "${"x".repeat(MAX_PLAN_RECORD_BYTES)}"`,
  )
  expect(await repairToolchains(root, ["0001-a"])).toBeUndefined()
})

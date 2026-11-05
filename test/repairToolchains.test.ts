import { expect, test } from "bun:test"
import { mkdir, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { planDirPath } from "../src/planPaths.ts"
import { repairToolchains } from "../src/repairToolchains.ts"
import { scratchDirectories } from "./execution.ts"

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

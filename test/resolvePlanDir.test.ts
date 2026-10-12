import { afterEach, expect, test } from "bun:test"
import { mkdir, mkdtemp, rm, symlink } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { resolvePlanDir } from "../src/resolvePlanDir.ts"

let base = ""
afterEach(async () => {
  if (base) {
    await rm(base, { recursive: true, force: true })
  }
})

test("plan resolution refuses external paths and symlink escapes", async () => {
  base = await mkdtemp(join(tmpdir(), "makina-resolution-"))
  const root = join(base, "repo")
  const outside = join(base, "outside")
  const plan = join(root, "docs/plans/0001-a")
  await mkdir(plan, { recursive: true })
  await mkdir(outside)
  await symlink(outside, join(root, "escape"))
  expect(await resolvePlanDir(root, "1")).toBe(plan)
  await expect(resolvePlanDir(root, "../outside")).rejects.toThrow("inside the repository")
  await expect(resolvePlanDir(root, "escape")).rejects.toThrow("inside the repository")
  await expect(resolvePlanDir(root, ".")).rejects.toThrow("inside the repository")
})

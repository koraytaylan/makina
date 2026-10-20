import { afterEach, expect, test } from "bun:test"
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises"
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

test("numbered resolution matches only plan directories by numeric value", async () => {
  base = await mkdtemp(join(tmpdir(), "makina-resolution-"))
  const root = join(base, "repo")
  const plans = join(root, "docs/plans")
  await mkdir(join(plans, "0002-real"), { recursive: true })
  await mkdir(join(plans, "0002_Not-A-Plan"))
  await writeFile(join(plans, "0001-notes.md"), "not a plan\n")
  await writeFile(join(plans, "0002-aaa.md"), "not a plan either\n")
  await symlink(join(plans, "0002-real"), join(plans, "0003-linked"))
  const padded = await Promise.all(["2", "0002", "00002"].map((arg) => resolvePlanDir(root, arg)))
  expect(padded).toEqual(Array.from({ length: 3 }, () => join(plans, "0002-real")))
  expect(await resolvePlanDir(root, "3")).toBe(join(plans, "0002-real"))
  await expect(resolvePlanDir(root, "1")).rejects.toThrow(
    `plan directory not found: '1' (looked for ${join(root, "1")}, docs/plans/1, docs/plans/0001-*)`,
  )
  await expect(resolvePlanDir(root, "10002")).rejects.toThrow("docs/plans/10002-*")
  await expect(resolvePlanDir(root, "0001-notes.md")).rejects.toThrow("plan directory not found")
})

test("a plan number shared by several plans is refused rather than guessed", async () => {
  base = await mkdtemp(join(tmpdir(), "makina-resolution-"))
  const root = join(base, "repo")
  const plans = join(root, "docs/plans")
  await mkdir(join(plans, "0004-b"), { recursive: true })
  await mkdir(join(plans, "0004-a"))
  await mkdir(join(plans, "0004-B-upper"))
  await expect(resolvePlanDir(root, "4")).rejects.toThrow(
    "plan number '4' is ambiguous: docs/plans/0004-a, docs/plans/0004-b",
  )
  expect(await resolvePlanDir(root, "0004-a")).toBe(join(plans, "0004-a"))
})

import { expect, test } from "bun:test"
import { chmod, mkdir, rm, symlink, writeFile } from "node:fs/promises"
import { join } from "node:path"
import process from "node:process"
import { resolvePlanDir } from "../src/resolvePlanDir.ts"
import { scratchDirectories } from "./execution.ts"

const scratch = scratchDirectories("makina-resolution-")

test("a bare published slug wins over a same-named checkout directory, but an explicit path stays literal", async () => {
  const root = await scratch()
  const slug = "0001-a"
  const published = join(root, "docs/plans", slug)
  const local = join(root, slug)
  await mkdir(local)
  expect(await resolvePlanDir(root, slug)).toBe(local)
  await mkdir(published, { recursive: true })
  expect(await resolvePlanDir(root, slug)).toBe(published)
  expect(await resolvePlanDir(root, `./${slug}`)).toBe(local)
})

test("plan resolution refuses external paths and symlink escapes", async () => {
  const base = await scratch()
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
  const base = await scratch()
  const root = join(base, "repo")
  const plans = join(root, "docs/plans")
  await mkdir(join(plans, "0002-real"), { recursive: true })
  await mkdir(join(plans, "0002_Not-A-Plan"))
  await writeFile(join(plans, "0001-notes.md"), "not a plan\n")
  await writeFile(join(plans, "0002-aaa.md"), "not a plan either\n")
  await symlink(join(plans, "0002-real"), join(plans, "0003-linked"))
  await mkdir(join(root, "2"))
  await mkdir(join(plans, "00002"))
  await symlink(join(plans, "0002-real"), join(root, "3"))
  const padded = await Promise.all(["2", "0002", "00002"].map((arg) => resolvePlanDir(root, arg)))
  expect(padded).toEqual(Array.from({ length: 3 }, () => join(plans, "0002-real")))
  await expect(resolvePlanDir(root, "3")).rejects.toThrow("plan number '3'")
  expect(await resolvePlanDir(root, "./3")).toBe(join(plans, "0002-real"))
  expect(await resolvePlanDir(root, "./2")).toBe(join(root, "2"))
  await expect(resolvePlanDir(root, "1")).rejects.toThrow(
    "plan directory not found: '1' (looked for docs/plans/0001-*)",
  )
  await expect(resolvePlanDir(root, "10002")).rejects.toThrow("docs/plans/10002-*")
  await expect(resolvePlanDir(root, "0001-notes.md")).rejects.toThrow("plan directory not found")
})

test("a plan number shared by several plans is refused rather than guessed", async () => {
  const base = await scratch()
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

/** Directory mode that grants nobody any access, making a directory unreadable. */
const NO_ACCESS_MODE = 0o000
/** Directory mode restored before cleanup so the scratch tree can be removed. */
const OWNER_ACCESS_MODE = 0o700
/** A free-text argument longer than any path component a filesystem accepts. */
const OVERLONG_ARGUMENT_LENGTH = 5000

test("free text too long for a path or holding a NUL byte is still a clear not-found refusal", async () => {
  const base = await scratch()
  const root = join(base, "repo")
  await mkdir(join(root, "docs/plans"), { recursive: true })
  await expect(resolvePlanDir(root, "x".repeat(OVERLONG_ARGUMENT_LENGTH))).rejects.toThrow(
    "plan directory not found",
  )
  await expect(resolvePlanDir(root, "a\0b")).rejects.toThrow("plan directory not found")
  // Positive control: a missing docs/plans holds no plans rather than failing.
  await rm(join(root, "docs"), { recursive: true })
  await expect(resolvePlanDir(root, "1")).rejects.toThrow("plan directory not found")
})

test("an unreadable docs/plans fails closed with its error instead of 'not found'", async () => {
  const base = await scratch()
  const root = join(base, "repo")
  const plans = join(root, "docs/plans")
  await mkdir(join(plans, "0001-a"), { recursive: true })
  await chmod(plans, NO_ACCESS_MODE)
  try {
    // Root bypasses permission bits, so the unreadable case is only observable for other users.
    if (process.getuid?.() !== 0) {
      await Promise.all(
        ["1", "0001-a"].map((arg) =>
          expect(resolvePlanDir(root, arg)).rejects.toMatchObject({ code: "EACCES" }),
        ),
      )
    }
  } finally {
    await chmod(plans, OWNER_ACCESS_MODE)
  }
  // Positive control: the same lookup succeeds once docs/plans is readable again.
  expect(await resolvePlanDir(root, "1")).toBe(join(plans, "0001-a"))
})

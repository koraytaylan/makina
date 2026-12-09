import { afterEach, expect, test } from "bun:test"
import { access, readFile, symlink } from "node:fs/promises"
import { join } from "node:path"
import { implementingArchitectRules } from "@makina/core/factoryRoles.ts"
import {
  ask,
  FILE_PATH,
  fixture,
  NEW_STRING,
  OLD_STRING,
  removeRoleHookFixtures,
  scratch,
} from "./claudeRoleHarness.ts"

afterEach(removeRoleHookFixtures)

/** The field NotebookEdit names its file in. */
const NOTEBOOK_PATH = "notebook_path"

test("a write outside the role's checkout is refused whatever the rules allow, and creates nothing", async () => {
  const f = await fixture(implementingArchitectRules())
  const elsewhere = join(await scratch(), "note.txt")
  const verdict = await ask(f, "Write", { [FILE_PATH]: elsewhere, content: "x" })
  expect(verdict.decision).toBe("deny")
  expect(String(verdict.reason)).toContain(
    `refused: ${elsewhere} is outside your checkout ${f.confinement.checkout}`,
  )
  await expect(access(elsewhere)).rejects.toThrow("ENOENT")
})

test("a write through a dangling link that steps back out of a linked directory is refused where it would land, and creates nothing", async () => {
  const f = await fixture(implementingArchitectRules())
  // Each pair of links reads as a path inside the checkout when `..` is taken as text.
  await symlink(join(f.root, ".makina"), join(f.checkout, "tree"))
  await symlink("tree/../planted", join(f.checkout, "stray"))
  await symlink(join(f.confinement.commonDirectory, "refs"), join(f.checkout, "store"))
  await symlink("store/../hooks/post-checkout", join(f.checkout, "hook"))
  const strays = [join(f.checkout, "stray"), join(f.checkout, "hook")]
  const verdicts = await Promise.all(
    strays.map((path) => ask(f, "Write", { [FILE_PATH]: path, content: "x" })),
  )
  expect(verdicts.map((verdict) => verdict.decision)).toEqual(["deny", "deny"])
  strays.forEach((path, index) => {
    expect(String(verdicts[index]?.reason)).toContain(
      `refused: ${path} is outside your checkout ${f.confinement.checkout}`,
    )
  })
  await expect(access(join(f.root, "planted"))).rejects.toThrow("ENOENT")
  await expect(
    access(join(f.confinement.commonDirectory, "hooks", "post-checkout")),
  ).rejects.toThrow("ENOENT")
})

test("a linked checkout's `.git` entry, which decides the Git configuration read there, is refused to Write, Edit and NotebookEdit by its name and through a link", async () => {
  const f = await fixture(implementingArchitectRules())
  const entry = join(f.checkout, ".git")
  const before = await readFile(entry, "utf8")
  await symlink(".git", join(f.checkout, "entry"))
  const named = [".git", entry, "entry", "notes/../.git"]
  const calls: ((path: string) => [string, Record<string, unknown>])[] = [
    (path) => ["Write", { [FILE_PATH]: path, content: "gitdir: /elsewhere" }],
    (path) => ["Edit", { [FILE_PATH]: path, [OLD_STRING]: "gitdir", [NEW_STRING]: "x" }],
    (path) => ["NotebookEdit", { [NOTEBOOK_PATH]: path }],
  ]
  const verdicts = await Promise.all(
    calls.flatMap((call) => named.map((path) => ask(f, ...call(path)))),
  )
  expect(verdicts.map(({ reason }) => reason)).toEqual(
    calls.flatMap(() =>
      named.map(
        (path) =>
          `refused: ${path} decides which Git configuration is read in your checkout ${f.confinement.checkout}, which edit and write tools never change`,
      ),
    ),
  )
  expect(await readFile(entry, "utf8")).toBe(before)
})

test("a repository-relative touch with a leading ** never allows a file outside the role's checkout", async () => {
  const f = await fixture([
    { action: "*", resource: "*", effect: "deny" },
    { action: "edit", resource: "**/*.ts", effect: "allow" },
    { action: "read", resource: "**/*.ts", effect: "allow" },
  ])
  const outside = join(await scratch(), "evil.ts")
  const verdict = await ask(f, "Write", { [FILE_PATH]: outside, content: "x" })
  expect(verdict.decision).toBe("deny")
  expect(String(verdict.reason)).toContain(
    `refused: ${outside} is outside your checkout ${f.confinement.checkout}`,
  )
  await expect(access(outside)).rejects.toThrow("ENOENT")
  const mainTree = join(f.root, "stray.ts")
  expect((await ask(f, "Write", { [FILE_PATH]: mainTree, content: "x" })).decision).toBe("deny")
  await expect(access(mainTree)).rejects.toThrow("ENOENT")
  expect(await ask(f, "Read", { [FILE_PATH]: outside })).toMatchObject({
    decision: "deny",
    reason: `refused: Read on ${outside} is not allowed for this role`,
  })
  expect((await ask(f, "Write", { [FILE_PATH]: "src/a.ts", content: "x" })).decision).toBe("allow")
})

test("a main-tree role's file-tool edits may not reach the shared Git directory, which its Bash writes only through Git", async () => {
  const f = await fixture(implementingArchitectRules(), true, true)
  const gitConfig = join(f.checkout, ".git", "config")
  const hook = join(f.checkout, ".git", "hooks", "pre-commit")
  const before = await readFile(gitConfig, "utf8")
  const refusal = `refused: ${gitConfig} is inside the shared Git directory ${f.confinement.commonDirectory}`
  expect(
    await ask(f, "Edit", { [FILE_PATH]: gitConfig, [OLD_STRING]: "[core]", [NEW_STRING]: "x" }),
  ).toMatchObject({
    decision: "deny",
    reason: expect.stringContaining(refusal),
  })
  expect(await ask(f, "Write", { [FILE_PATH]: hook, content: "#!/bin/sh\n" })).toMatchObject({
    decision: "deny",
    reason: expect.stringContaining(`refused: ${hook} is inside the shared Git directory`),
  })
  expect(await readFile(gitConfig, "utf8")).toBe(before)
  await expect(access(hook)).rejects.toThrow("ENOENT")
  expect(
    (
      await ask(f, "Edit", {
        [FILE_PATH]: join(f.checkout, "README.md"),
        [OLD_STRING]: "fixture",
        [NEW_STRING]: "x",
      })
    ).decision,
  ).toBe("allow")
})

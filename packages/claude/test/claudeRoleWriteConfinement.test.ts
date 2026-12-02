import { afterEach, expect, test } from "bun:test"
import { access, readFile } from "node:fs/promises"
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

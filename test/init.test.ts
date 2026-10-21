import { afterEach, expect, test } from "bun:test"
import { lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises"
import { homedir, tmpdir } from "node:os"
import { join, relative } from "node:path"
import { currentBranch, git, gitOk, revParse } from "../src/git.ts"
import { expandInitializationPath, initializeMakina } from "../src/init.ts"
import { initTestRepository } from "./execution.ts"
import { pinHermeticGitIdentity } from "./init.ts"

const roots: string[] = []
pinHermeticGitIdentity()
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

async function fixture(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "makina-init-"))
  roots.push(root)
  return root
}

test("initializes a plain folder with an empty conventional commit and develop from main", async () => {
  const root = await fixture()
  await writeFile(join(root, "keep.txt"), "user work")
  expect((await initializeMakina(root)).report).toContain("Makina initialized")
  expect(await currentBranch(root)).toBe("develop")
  expect(await revParse(root, "main")).toBe(await revParse(root, "develop^"))
  expect((await gitOk(root, ["log", "-1", "--format=%s", "main"])).trim()).toBe(
    "chore: initial commit",
  )
  expect(await gitOk(root, ["ls-tree", "-r", "--name-only", "main"])).toBe("")
  expect((await gitOk(root, ["log", "-1", "--format=%s"])).trim()).toBe(
    "chore(makina): initialize plan scaffold",
  )
  expect(await gitOk(root, ["ls-tree", "-r", "--name-only", "HEAD"])).toBe(
    ".makina/.gitignore\ndocs/plans/README.md\n",
  )
  expect(await readFile(join(root, "keep.txt"), "utf8")).toBe("user work")
  const guide = await readFile(join(root, "docs/plans/README.md"), "utf8")
  for (const term of [
    "ARCHITECTURE.md",
    "Done when",
    "makina-plan-approve",
    "makina-implement",
    "merged_as",
    "roll-up",
    "immutable",
  ]) {
    expect(guide).toContain(term)
  }
  await writeFile(join(root, ".makina/factory.toml"), "base_branch = 'develop'")
  await mkdir(join(root, ".makina/factory"))
  await writeFile(join(root, ".makina/factory/state.json"), "{}")
  expect((await git(root, ["check-ignore", ".makina/factory/state.json"])).code).toBe(0)
  expect((await git(root, ["check-ignore", ".makina/factory.toml"])).code).toBe(0)
  expect((await git(root, ["check-ignore", ".makina/.gitignore"])).code).toBe(1)
})

test("creates a named child with its own repository even inside an existing repository", async () => {
  const root = await fixture()
  await initTestRepository(root, "feature")
  await initializeMakina(root, "new project")
  expect(await currentBranch(root)).toBe("feature")
  expect(await currentBranch(join(root, "new project"))).toBe("develop")
  expect((await initializeMakina(root, "new project")).directory).toBe(join(root, "new project"))
  await Promise.all(
    [".git", "nested/.git/repo", ".git/../escape", "bad\\path", "bad\nname"].map((folder) =>
      expect(initializeMakina(root, folder)).rejects.toThrow("initialization path"),
    ),
  )
})

test("existing history, active branch, index, and custom scaffold survive repeated initialization", async () => {
  const root = await fixture()
  await initializeMakina(root)
  const head = await revParse(root, "HEAD")
  await writeFile(join(root, "staged.txt"), "keep")
  await gitOk(root, ["add", "staged.txt"])
  await writeFile(join(root, "docs/plans/README.md"), "custom guide")
  await writeFile(join(root, ".makina/.gitignore"), "custom ignores")
  await mkdir(join(root, "nested"))
  expect((await initializeMakina(join(root, "nested"))).report).toContain("preserved")
  expect(await revParse(root, "HEAD")).toBe(head)
  expect(await currentBranch(root)).toBe("develop")
  expect(await gitOk(root, ["diff", "--cached", "--name-only"])).toBe("staged.txt\n")
  expect(await readFile(join(root, "docs/plans/README.md"), "utf8")).toBe("custom guide")
  expect(await readFile(join(root, ".makina/.gitignore"), "utf8")).toBe("custom ignores")
})

test("relative, absolute, and existing non-Git paths initialize the exact target", async () => {
  const root = await fixture()
  await mkdir(join(root, "session"))
  const relativeResult = await initializeMakina(join(root, "session"), "../nested/project")
  expect(relativeResult.directory).toBe(join(root, "nested/project"))
  expect(await currentBranch(relativeResult.directory)).toBe("develop")
  const absolute = await initializeMakina(join(root, "session"), join(root, "absolute/project"))
  expect(absolute.directory).toBe(join(root, "absolute/project"))
  expect(await currentBranch(absolute.directory)).toBe("develop")
  await writeFile(join(root, "session/keep"), "user data")
  expect((await initializeMakina(root, "./session")).directory).toBe(join(root, "session"))
  expect(await readFile(join(root, "session/keep"), "utf8")).toBe("user data")
})

test("explicit dot paths work and file targets are refused", async () => {
  const root = await fixture()
  expect((await initializeMakina(root, ".")).directory).toBe(root)
  await writeFile(join(root, "file"), "keep")
  await expect(initializeMakina(root, "file")).rejects.toThrow()
  expect(await readFile(join(root, "file"), "utf8")).toBe("keep")
})

test("home-prefixed paths initialize under home rather than a literal tilde in the session folder", async () => {
  const root = await fixture()
  const session = join(root, "session")
  await mkdir(session)
  const path = `~/${relative(homedir(), root)}/home project`
  const result = await initializeMakina(session, path)
  expect(result.directory).toBe(join(root, "home project"))
  expect(await currentBranch(result.directory)).toBe("develop")
  await expect(lstat(join(session, "~"))).rejects.toThrow()
  expect(expandInitializationPath("~")).toBe(homedir())
  expect(expandInitializationPath("./~/literal")).toBe("./~/literal")
  await expect(initializeMakina(session, "~someone/project")).rejects.toThrow("not ~user paths")
})

test("canonicalizes directory aliases and refuses Git metadata aliases before creating paths", async () => {
  const root = await fixture()
  await mkdir(join(root, "target"))
  await symlink(join(root, "target"), join(root, "alias"))
  expect((await initializeMakina(root, "alias/new project")).directory).toBe(
    join(root, "target/new project"),
  )
  await symlink(join(root, "target/new project/.git"), join(root, "metadata"))
  await expect(initializeMakina(root, "metadata/forbidden")).rejects.toThrow("inside .git")
  await expect(lstat(join(root, "metadata/forbidden"))).rejects.toThrow()
})

test("unborn repositories get an empty commit without consuming staged files", async () => {
  const root = await fixture()
  await initTestRepository(root, "old-default")
  await writeFile(join(root, "staged.txt"), "keep")
  await gitOk(root, ["add", "staged.txt"])
  await initializeMakina(root)
  expect(await currentBranch(root)).toBe("develop")
  expect(await gitOk(root, ["ls-tree", "-r", "--name-only", "main"])).toBe("")
  expect(await gitOk(root, ["ls-tree", "-r", "--name-only", "HEAD"])).toBe(
    ".makina/.gitignore\ndocs/plans/README.md\n",
  )
  expect(await gitOk(root, ["diff", "--cached", "--name-only"])).toBe("staged.txt\n")
})

test("existing repositories on other branches refuse without scaffold changes", async () => {
  const root = await fixture()
  await initTestRepository(root, "feature")
  await gitOk(root, ["commit", "--allow-empty", "-m", "chore: initial commit"])
  const head = await revParse(root, "HEAD")
  await expect(initializeMakina(root)).rejects.toThrow("switch to develop")
  expect(await revParse(root, "HEAD")).toBe(head)
  expect(await currentBranch(root)).toBe("feature")
  expect(await gitOk(root, ["status", "--porcelain"])).toBe("")
})

test("scaffold commits on existing develop exclude unrelated staged and unstaged work", async () => {
  const root = await fixture()
  await initTestRepository(root, "develop")
  await gitOk(root, ["commit", "--allow-empty", "-m", "chore: initial commit"])
  await writeFile(join(root, "staged.txt"), "staged")
  await writeFile(join(root, "untracked.txt"), "untracked")
  await gitOk(root, ["add", "staged.txt"])
  await initializeMakina(root)
  expect(await gitOk(root, ["ls-tree", "-r", "--name-only", "HEAD"])).toBe(
    ".makina/.gitignore\ndocs/plans/README.md\n",
  )
  expect(await gitOk(root, ["diff", "--cached", "--name-only"])).toBe("staged.txt\n")
  expect(await readFile(join(root, "untracked.txt"), "utf8")).toBe("untracked")
})

test("a rejected scaffold commit leaves nothing behind, so a rerun commits the scaffold", async () => {
  const root = await fixture()
  await initTestRepository(root, "develop")
  await gitOk(root, ["commit", "--allow-empty", "-m", "chore: initial commit"])
  const head = await revParse(root, "HEAD")
  const hooks = join(root, ".hooks")
  await mkdir(hooks)
  await writeFile(join(hooks, "pre-commit"), "#!/bin/sh\nexit 1\n", { mode: 0o755 })
  await gitOk(root, ["config", "core.hooksPath", hooks])
  await writeFile(join(root, "staged.txt"), "staged")
  await gitOk(root, ["add", "staged.txt"])
  await expect(initializeMakina(root)).rejects.toThrow()
  expect(await revParse(root, "HEAD")).toBe(head)
  await expect(lstat(join(root, "docs/plans/README.md"))).rejects.toThrow()
  await expect(lstat(join(root, ".makina/.gitignore"))).rejects.toThrow()
  expect(await gitOk(root, ["diff", "--cached", "--name-only"])).toBe("staged.txt\n")
  await gitOk(root, ["config", "--unset", "core.hooksPath"])
  const { report } = await initializeMakina(root)
  expect(report).toContain(
    'committed docs/plans/README.md and .makina/.gitignore on develop as "chore(makina): initialize plan scaffold"',
  )
  expect(await gitOk(root, ["ls-tree", "-r", "--name-only", "HEAD"])).toBe(
    ".makina/.gitignore\ndocs/plans/README.md\n",
  )
  const scaffold = await revParse(root, "HEAD")
  const rerun = await initializeMakina(root)
  expect(rerun.report).toContain("preserved (already exists)")
  expect(rerun.report).toEndWith("; nothing new to commit.")
  expect(rerun.report).not.toContain("committed")
  expect(await revParse(root, "HEAD")).toBe(scaffold)
})

test("refuses symlinked scaffold directories and files without touching their targets", async () => {
  const root = await fixture()
  const outside = await fixture()
  await symlink(outside, join(root, "docs"))
  await expect(initializeMakina(root)).rejects.toThrow("not a directory")
  await rm(join(root, "docs"))
  await mkdir(join(root, "docs/plans"), { recursive: true })
  await writeFile(join(outside, "guide"), "private")
  await symlink(join(outside, "guide"), join(root, "docs/plans/README.md"))
  await expect(initializeMakina(root)).rejects.toThrow("not a regular file")
  expect(await readFile(join(outside, "guide"), "utf8")).toBe("private")
})

import { expect, test } from "bun:test"
import { lstat, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { join, relative } from "node:path"
import { APPROVE_COMMAND_NAME, IMPLEMENT_COMMAND_NAME } from "../src/commandText.ts"
import { configuredBaseBranch, loadFactoryConfig, writeFactoryConfigText } from "../src/config.ts"
import { git, gitOk } from "../src/git.ts"
import { currentBranch, revParse } from "../src/gitRepository.ts"
import { expandInitializationPath, initializeMakina } from "../src/init.ts"
import { initTestRepository, scratchDirectories } from "./execution.ts"
import { pinHermeticGitIdentity } from "./init.ts"

pinHermeticGitIdentity()

const fixture = scratchDirectories("makina-init-")

/** The branch Git itself gives a new repository on this machine, which makina must keep. */
async function gitsDefaultBranch(): Promise<string> {
  const probe = await fixture()
  await gitOk(probe, ["init", "-q"])
  return currentBranch(probe)
}

test("initializes a plain folder with an empty conventional commit on the branch Git gives it", async () => {
  const root = await fixture()
  const branch = await gitsDefaultBranch()
  await writeFile(join(root, "keep.txt"), "user work")
  expect((await initializeMakina(root, "", "code-mode")).report).toContain("Makina initialized")
  expect(await currentBranch(root)).toBe(branch)
  expect(await gitOk(root, ["rev-list", "--count", "HEAD"])).toBe("2\n")
  expect((await gitOk(root, ["log", "-1", "--format=%s", "HEAD^"])).trim()).toBe(
    "chore: initial commit",
  )
  expect(await gitOk(root, ["ls-tree", "-r", "--name-only", "HEAD^"])).toBe("")
  expect(await loadFactoryConfig(root).then((config) => config.baseBranch)).toBe(branch)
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
    APPROVE_COMMAND_NAME,
    IMPLEMENT_COMMAND_NAME,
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
  await initializeMakina(root, "new project", "code-mode")
  expect(await currentBranch(root)).toBe("feature")
  expect(await currentBranch(join(root, "new project"))).toBe(await gitsDefaultBranch())
  expect((await initializeMakina(root, "new project", "code-mode")).directory).toBe(
    join(root, "new project"),
  )
  await Promise.all(
    [".git", "nested/.git/repo", ".git/../escape", "bad\\path", "bad\nname"].map((folder) =>
      expect(initializeMakina(root, folder, "code-mode")).rejects.toThrow("initialization path"),
    ),
  )
})

test("existing history, active branch, index, and custom scaffold survive repeated initialization", async () => {
  const root = await fixture()
  await initializeMakina(root, "", "code-mode")
  const head = await revParse(root, "HEAD")
  await writeFile(join(root, "staged.txt"), "keep")
  await gitOk(root, ["add", "staged.txt"])
  await writeFile(join(root, "docs/plans/README.md"), "custom guide")
  await writeFile(join(root, ".makina/.gitignore"), "custom ignores")
  await mkdir(join(root, "nested"))
  expect((await initializeMakina(join(root, "nested"), "", "code-mode")).report).toContain(
    "preserved",
  )
  expect(await revParse(root, "HEAD")).toBe(head)
  expect(await currentBranch(root)).toBe(await gitsDefaultBranch())
  expect(await gitOk(root, ["diff", "--cached", "--name-only"])).toBe("staged.txt\n")
  expect(await readFile(join(root, "docs/plans/README.md"), "utf8")).toBe("custom guide")
  expect(await readFile(join(root, ".makina/.gitignore"), "utf8")).toBe("custom ignores")
})

test("relative, absolute, and existing non-Git paths initialize the exact target", async () => {
  const root = await fixture()
  await mkdir(join(root, "session"))
  const relativeResult = await initializeMakina(
    join(root, "session"),
    "../nested/project",
    "code-mode",
  )
  expect(relativeResult.directory).toBe(join(root, "nested/project"))
  expect(await currentBranch(relativeResult.directory)).toBe(await gitsDefaultBranch())
  const absolute = await initializeMakina(
    join(root, "session"),
    join(root, "absolute/project"),
    "code-mode",
  )
  expect(absolute.directory).toBe(join(root, "absolute/project"))
  expect(await currentBranch(absolute.directory)).toBe(await gitsDefaultBranch())
  await writeFile(join(root, "session/keep"), "user data")
  expect((await initializeMakina(root, "./session", "code-mode")).directory).toBe(
    join(root, "session"),
  )
  expect(await readFile(join(root, "session/keep"), "utf8")).toBe("user data")
})

test("explicit dot paths work and file targets are refused", async () => {
  const root = await fixture()
  expect((await initializeMakina(root, ".", "code-mode")).directory).toBe(root)
  await writeFile(join(root, "file"), "keep")
  await expect(initializeMakina(root, "file", "code-mode")).rejects.toThrow()
  expect(await readFile(join(root, "file"), "utf8")).toBe("keep")
})

test("home-prefixed paths initialize under home rather than a literal tilde in the session folder", async () => {
  const root = await fixture()
  const session = join(root, "session")
  await mkdir(session)
  const path = `~/${relative(homedir(), root)}/home project`
  const result = await initializeMakina(session, path, "code-mode")
  expect(result.directory).toBe(join(root, "home project"))
  expect(await currentBranch(result.directory)).toBe(await gitsDefaultBranch())
  await expect(lstat(join(session, "~"))).rejects.toThrow()
  expect(expandInitializationPath("~")).toBe(homedir())
  expect(expandInitializationPath("./~/literal")).toBe("./~/literal")
  await expect(initializeMakina(session, "~someone/project", "code-mode")).rejects.toThrow(
    "not ~user paths",
  )
})

test("canonicalizes directory aliases and refuses Git metadata aliases before creating paths", async () => {
  const root = await fixture()
  await mkdir(join(root, "target"))
  await symlink(join(root, "target"), join(root, "alias"))
  expect((await initializeMakina(root, "alias/new project", "code-mode")).directory).toBe(
    join(root, "target/new project"),
  )
  await symlink(join(root, "target/new project/.git"), join(root, "metadata"))
  await expect(initializeMakina(root, "metadata/forbidden", "code-mode")).rejects.toThrow(
    "inside .git",
  )
  await expect(lstat(join(root, "metadata/forbidden"))).rejects.toThrow()
})

test("unborn repositories get an empty commit without consuming staged files", async () => {
  const root = await fixture()
  await initTestRepository(root, "old-default")
  await writeFile(join(root, "staged.txt"), "keep")
  await gitOk(root, ["add", "staged.txt"])
  await initializeMakina(root, "", "code-mode")
  expect(await currentBranch(root)).toBe("old-default")
  expect(await gitOk(root, ["ls-tree", "-r", "--name-only", "HEAD^"])).toBe("")
  expect(await gitOk(root, ["ls-tree", "-r", "--name-only", "HEAD"])).toBe(
    ".makina/.gitignore\ndocs/plans/README.md\n",
  )
  expect(await gitOk(root, ["diff", "--cached", "--name-only"])).toBe("staged.txt\n")
})

test("an existing repository on any branch is initialized there and keeps that name as its base branch", async () => {
  const root = await fixture()
  await initTestRepository(root, "fuckyou")
  await gitOk(root, ["commit", "--allow-empty", "-m", "chore: initial commit"])
  const { report } = await initializeMakina(root, "", "code-mode")
  expect(await currentBranch(root)).toBe("fuckyou")
  expect(await configuredBaseBranch(root)).toBe("fuckyou")
  expect((await loadFactoryConfig(root)).baseBranch).toBe("fuckyou")
  expect(report).toContain('on fuckyou as "chore(makina): initialize plan scaffold"')
  expect(report).toContain("Base branch fuckyou saved as base_branch in .makina/factory.toml")
  expect(await gitOk(root, ["status", "--porcelain"])).toBe("")
  const head = await revParse(root, "HEAD")
  const rerun = await initializeMakina(root, "", "code-mode")
  expect(rerun.report).toContain("nothing new to commit")
  expect(rerun.report).not.toContain("saved as base_branch")
  expect(await revParse(root, "HEAD")).toBe(head)
})

test("an existing repository on develop saves no base branch, which is the default", async () => {
  const root = await fixture()
  await initTestRepository(root, "develop")
  await gitOk(root, ["commit", "--allow-empty", "-m", "chore: initial commit"])
  await initializeMakina(root, "", "code-mode")
  expect(await configuredBaseBranch(root)).toBeUndefined()
})

test("init keeps the settings it finds and refuses a checkout off the configured base branch", async () => {
  const root = await fixture()
  await initTestRepository(root, "feature")
  await gitOk(root, ["commit", "--allow-empty", "-m", "chore: initial commit"])
  await writeFactoryConfigText(root, 'base_branch = "trunk"\nconcurrency = 2\n')
  const head = await revParse(root, "HEAD")
  await expect(initializeMakina(root, "", "code-mode")).rejects.toThrow(
    "switch to trunk, the base_branch in .makina/factory.toml",
  )
  expect(await revParse(root, "HEAD")).toBe(head)
  expect(await currentBranch(root)).toBe("feature")
  await expect(lstat(join(root, "docs/plans/README.md"))).rejects.toThrow()
  await gitOk(root, ["switch", "-c", "trunk"])
  await initializeMakina(root, "", "code-mode")
  expect(await readFile(join(root, ".makina/factory.toml"), "utf8")).toBe(
    'base_branch = "trunk"\nconcurrency = 2\n',
  )
})

test("a detached HEAD is refused without scaffold changes", async () => {
  const root = await fixture()
  await initTestRepository(root, "feature")
  await gitOk(root, ["commit", "--allow-empty", "-m", "chore: initial commit"])
  await gitOk(root, ["checkout", "-q", "--detach"])
  const head = await revParse(root, "HEAD")
  await expect(initializeMakina(root, "", "code-mode")).rejects.toThrow("HEAD is detached")
  expect(await revParse(root, "HEAD")).toBe(head)
  await expect(lstat(join(root, "docs/plans/README.md"))).rejects.toThrow()
  expect(await gitOk(root, ["status", "--porcelain"])).toBe("")
})

test("scaffold commits on existing develop exclude unrelated staged and unstaged work", async () => {
  const root = await fixture()
  await initTestRepository(root, "develop")
  await gitOk(root, ["commit", "--allow-empty", "-m", "chore: initial commit"])
  await writeFile(join(root, "staged.txt"), "staged")
  await writeFile(join(root, "untracked.txt"), "untracked")
  await gitOk(root, ["add", "staged.txt"])
  await initializeMakina(root, "", "code-mode")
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
  await expect(initializeMakina(root, "", "code-mode")).rejects.toThrow()
  expect(await revParse(root, "HEAD")).toBe(head)
  await expect(lstat(join(root, "docs/plans/README.md"))).rejects.toThrow()
  await expect(lstat(join(root, ".makina/.gitignore"))).rejects.toThrow()
  expect(await gitOk(root, ["diff", "--cached", "--name-only"])).toBe("staged.txt\n")
  await gitOk(root, ["config", "--unset", "core.hooksPath"])
  const { report } = await initializeMakina(root, "", "code-mode")
  expect(report).toContain(
    'committed docs/plans/README.md and .makina/.gitignore on develop as "chore(makina): initialize plan scaffold"',
  )
  expect(await gitOk(root, ["ls-tree", "-r", "--name-only", "HEAD"])).toBe(
    ".makina/.gitignore\ndocs/plans/README.md\n",
  )
  const scaffold = await revParse(root, "HEAD")
  const rerun = await initializeMakina(root, "", "code-mode")
  expect(rerun.report).toContain("preserved (already exists)")
  expect(rerun.report).toEndWith("; nothing new to commit.")
  expect(rerun.report).not.toContain("committed")
  expect(await revParse(root, "HEAD")).toBe(scaffold)
})

test("refuses symlinked scaffold directories and files without touching their targets", async () => {
  const root = await fixture()
  const outside = await fixture()
  await symlink(outside, join(root, "docs"))
  await expect(initializeMakina(root, "", "code-mode")).rejects.toThrow("not a directory")
  await rm(join(root, "docs"))
  await mkdir(join(root, "docs/plans"), { recursive: true })
  await writeFile(join(outside, "guide"), "private")
  await symlink(join(outside, "guide"), join(root, "docs/plans/README.md"))
  await expect(initializeMakina(root, "", "code-mode")).rejects.toThrow("not a regular file")
  expect(await readFile(join(outside, "guide"), "utf8")).toBe("private")
})

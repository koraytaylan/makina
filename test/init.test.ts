import { afterEach, expect, test } from "bun:test"
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { currentBranch, git, gitOk, revParse } from "../src/git.ts"
import { initializeMakina } from "../src/init.ts"

const roots: string[] = []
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
  expect(await initializeMakina(root)).toContain("Makina initialized")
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
  expect((await git(root, ["check-ignore", ".makina/factory.toml"])).code).toBe(1)
  expect((await git(root, ["check-ignore", ".makina/.gitignore"])).code).toBe(1)
})

test("creates a named child with its own repository even inside an existing repository", async () => {
  const root = await fixture()
  await gitOk(root, ["init", "-q", "-b", "feature"])
  await initializeMakina(root, "new project")
  expect(await currentBranch(root)).toBe("feature")
  expect(await currentBranch(join(root, "new project"))).toBe("develop")
  await expect(initializeMakina(root, "new project")).rejects.toThrow()
  await Promise.all(
    ["../escape", "/absolute", ".", "..", ".git", "bad\\path", "bad\nname"].map((folder) =>
      expect(initializeMakina(root, folder)).rejects.toThrow("folder must"),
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
  expect(await initializeMakina(join(root, "nested"))).toContain("preserved")
  expect(await revParse(root, "HEAD")).toBe(head)
  expect(await currentBranch(root)).toBe("develop")
  expect(await gitOk(root, ["diff", "--cached", "--name-only"])).toBe("staged.txt\n")
  expect(await readFile(join(root, "docs/plans/README.md"), "utf8")).toBe("custom guide")
  expect(await readFile(join(root, ".makina/.gitignore"), "utf8")).toBe("custom ignores")
})

test("unborn repositories get an empty commit without consuming staged files", async () => {
  const root = await fixture()
  await gitOk(root, ["init", "-q", "-b", "old-default"])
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
  await gitOk(root, ["init", "-q", "-b", "feature"])
  await gitOk(root, ["commit", "--allow-empty", "-m", "chore: initial commit"])
  const head = await revParse(root, "HEAD")
  await expect(initializeMakina(root)).rejects.toThrow("switch to develop")
  expect(await revParse(root, "HEAD")).toBe(head)
  expect(await currentBranch(root)).toBe("feature")
  expect(await gitOk(root, ["status", "--porcelain"])).toBe("")
})

test("scaffold commits on existing develop exclude unrelated staged and unstaged work", async () => {
  const root = await fixture()
  await gitOk(root, ["init", "-q", "-b", "develop"])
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

import { afterEach, expect, test } from "bun:test"
import { chmod, mkdir, readdir, realpath, rm, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { GIT_DIR_KEY, GIT_INDEX_FILE_KEY } from "../src/externalKeys.ts"
import { gitOk } from "../src/git.ts"
import {
  branchHead,
  commonDirectoryAndOwner,
  currentBranch,
  gitCommonDir,
  headAndBranch,
  isAncestor,
  owningCheckoutRoot,
  repositoryRoot,
  revParse,
  tryRepositoryRoot,
} from "../src/gitRepository.ts"
import { LOCAL_FACTORY_SETTINGS, statusClean } from "../src/gitStatus.ts"
import { commitAll, commitTree, mergeTree } from "../src/gitTree.ts"
import { withEnv } from "./env.ts"
import { EXECUTABLE_MODE, initTestRepository, removeFixtures } from "./execution.ts"
import {
  commonFailure,
  gitDirectories,
  repository,
  scratchDirectory,
  separateDotGitDirectory,
  separateGitDirectory,
} from "./gitFixtures.ts"

afterEach(() => removeFixtures(gitDirectories.splice(0)))

/**
 * Git's own words for a `.git` file that names no repository, which differ by version: "not a git repository"
 * until Git 2.54, "gitfile does not point to a valid repository" in Git 2.56.
 */
const NO_REPOSITORY = /not a git repository|does not point to a valid repository/u

test("a separate Git directory's owner is the main working tree its core.worktree records, never the linked checkout", async () => {
  const { main, gitDir, linked } = await separateGitDirectory()
  await gitOk(main, ["--git-dir", gitDir, "config", "core.worktree", main])
  expect(await commonDirectoryAndOwner(linked)).toEqual({ common: gitDir, owner: main })
  expect(await commonDirectoryAndOwner(main)).toEqual({ common: gitDir, owner: main })
})

test("a separate Git directory that records no main working tree is refused, never owned by the linked checkout", async () => {
  const { gitDir, linked } = await separateGitDirectory()
  const message = await commonFailure(linked)
  expect(message).toBe(
    `refused: ${linked} has a separate Git directory ${gitDir} that records no main working tree`,
  )
})

test("a main working tree whose separate Git directory is named .git is owned by itself, never by the directory's parent", async () => {
  const base = await realpath(await scratchDirectory())
  const main = join(base, "proj")
  const gitDir = join(base, "store", ".git")
  await mkdir(main)
  await mkdir(join(base, "store"))
  await gitOk(main, ["init", "-q", "--separate-git-dir", gitDir])
  await gitOk(main, ["config", "user.email", "test@example.invalid"])
  await gitOk(main, ["config", "user.name", "test"])
  await gitOk(main, ["config", "commit.gpgsign", "false"])
  await writeFile(join(main, "README"), "readme\n")
  await commitAll(main, "test: init")
  expect(await commonDirectoryAndOwner(main)).toEqual({ common: gitDir, owner: main })
  expect(await owningCheckoutRoot(main)).toBe(main)
})

test("a linked checkout of a separate Git directory named .git is owned by the main working tree its core.worktree records, never the directory's parent", async () => {
  const { main, gitDir, linked } = await separateDotGitDirectory()
  await gitOk(main, ["--git-dir", gitDir, "config", "core.worktree", main])
  expect(await commonDirectoryAndOwner(linked)).toEqual({ common: gitDir, owner: main })
  expect(await owningCheckoutRoot(linked)).toBe(main)
})

test("a linked checkout of a separate Git directory named .git that records no core.worktree is owned by the work tree Git itself reports for it, its parent", async () => {
  const { gitDir, linked } = await separateDotGitDirectory()
  const parent = dirname(gitDir)
  expect(await commonDirectoryAndOwner(linked)).toEqual({ common: gitDir, owner: parent })
  expect(await owningCheckoutRoot(linked)).toBe(parent)
})

test("a recorded main working tree that is gone fails closed, naming its path", async () => {
  const { main, gitDir } = await separateGitDirectory()
  await gitOk(main, ["--git-dir", gitDir, "config", "core.worktree", main])
  await rm(main, { recursive: true, force: true })
  const message = await commonFailure(gitDir)
  expect(message).toContain(`git rev-parse --show-toplevel failed in ${main}`)
})

test("a recorded main working tree of another repository is refused by its path", async () => {
  const { gitDir, main } = await separateGitDirectory()
  const other = join(await scratchDirectory(), "other")
  await mkdir(other)
  await initTestRepository(other)
  await gitOk(main, ["--git-dir", gitDir, "config", "core.worktree", other])
  expect(await commonFailure(gitDir)).toBe(
    `refused: ${other} is recorded as the main working tree of ${gitDir}, but is not a work tree of it`,
  )
})

test("a recorded main working tree that exists but is not a work tree of the Git directory is refused by its path", async () => {
  const { main, gitDir } = await separateGitDirectory()
  const stranger = join(await scratchDirectory(), "stranger")
  await mkdir(stranger)
  await gitOk(main, ["--git-dir", gitDir, "config", "core.worktree", stranger])
  const message = await commonFailure(gitDir)
  expect(message).toBe(
    `refused: ${stranger} is recorded as the main working tree of ${gitDir}, but is not a work tree of it`,
  )
})

test("the common directory and its owning checkout come from one query, and a non-repository reports Git's own failure", async () => {
  const { root } = await repository()
  const canonical = await realpath(root)
  const worktree = join(root, ".makina", "factory", "0002-pair", "wt", "task")
  await mkdir(dirname(worktree), { recursive: true })
  await gitOk(root, ["worktree", "add", "-q", "-b", "pair-task", worktree])
  expect(await commonDirectoryAndOwner(worktree)).toEqual({
    common: await gitCommonDir(root),
    owner: canonical,
  })
  const outside = await scratchDirectory()
  const message = await commonFailure(outside)
  expect(message).toContain(
    `git rev-parse --path-format=absolute --git-common-dir failed in ${outside}`,
  )
  expect(message).not.toContain("refused:")
  expect(await readdir(outside)).toEqual([])
})

test("a checkout whose Git directory is missing reports the real --git-common-dir failure, not a refusal", async () => {
  const broken = await scratchDirectory()
  await writeFile(join(broken, ".git"), `gitdir: ${join(broken, "missing-gitdir")}\n`)
  const message = await commonFailure(broken)
  expect(message).toContain(
    `git rev-parse --path-format=absolute --git-common-dir failed in ${broken}`,
  )
  expect(message).toMatch(NO_REPOSITORY)
  expect(message).not.toContain("refused:")
})

test("the repository root is found from a nested directory and refused outside a work tree", async () => {
  const { root } = await repository()
  const canonical = await realpath(root)
  const nested = join(root, "a", "b")
  await mkdir(nested, { recursive: true })
  expect(await tryRepositoryRoot(nested)).toBe(canonical)
  expect(await repositoryRoot(nested)).toBe(canonical)
  const outside = await scratchDirectory()
  const directories = [outside, join(root, ".git")]
  expect(await Promise.all(directories.map(tryRepositoryRoot))).toEqual([undefined, undefined])
  await Promise.all(
    directories.map((directory) =>
      expect(repositoryRoot(directory)).rejects.toThrow(
        `refused: ${directory} is not a git repository`,
      ),
    ),
  )
})

test("ancestry is decided by exit status and an undecidable query throws Git's diagnostics", async () => {
  const { root } = await repository()
  const base = (await gitOk(root, ["rev-parse", "HEAD"])).trim()
  await writeFile(join(root, "tracked.txt"), "next\n")
  await gitOk(root, ["commit", "-qam", "test: next"])
  const head = (await gitOk(root, ["rev-parse", "HEAD"])).trim()
  expect(await isAncestor(root, base, head)).toBe(true)
  expect(await isAncestor(root, head, base)).toBe(false)
  const missing = "0".repeat(base.length)
  await expect(isAncestor(root, missing, head)).rejects.toThrow(
    `git merge-base --is-ancestor ${missing} ${head} failed in ${root}:`,
  )
})

test("commitAll commits the exact message streamed on standard input", async () => {
  const { root } = await repository()
  await writeFile(join(root, "tracked.txt"), "changed\n")
  const message =
    "fix(scope): subject — ünïcode\n\nBody line with # hash, 'quotes' and $dollars\n  indented"
  const head = await commitAll(root, message)
  expect(await gitOk(root, ["log", "-1", "--format=%B", head])).toBe(`${message}\n\n`)
  expect(await gitOk(root, ["hash-object", "--stdin"], { input: "changed\n" })).toBe(
    await gitOk(root, ["hash-object", "tracked.txt"]),
  )
})

test("commitAll runs commit hooks by default and seals the staged tree without them on request", async () => {
  const { root } = await repository()
  const hook = join(root, ".git-hooks", "pre-commit")
  await writeFile(hook, "#!/bin/sh\nprintf rewritten > tracked.txt && git add tracked.txt\n")
  await chmod(hook, EXECUTABLE_MODE)
  await writeFile(join(root, "tracked.txt"), "proven\n")
  const sealed = await commitAll(root, "test: sealed", { withoutHooks: true })
  expect(await gitOk(root, ["show", `${sealed}:tracked.txt`])).toBe("proven\n")
  await writeFile(join(root, "tracked.txt"), "hooked\n")
  const hooked = await commitAll(root, "test: hooked")
  expect(await gitOk(root, ["show", `${hooked}:tracked.txt`])).toBe("rewritten")
})

test("commitTree creates a detached commit with ordered parents and moves no ref, index or file", async () => {
  const { root } = await repository()
  const base = await branchHead(root, "main")
  await writeFile(join(root, "tracked.txt"), "side\n")
  const side = await commitAll(root, "test: side")
  const tree = (await gitOk(root, ["rev-parse", `${side}^{tree}`])).trim()
  const merge = await commitTree(root, tree, [side, base], "test: virtual merge")
  expect(await gitOk(root, ["rev-list", "--parents", "-n", "1", merge])).toBe(
    `${merge} ${side} ${base}\n`,
  )
  expect((await gitOk(root, ["rev-parse", `${merge}^{tree}`])).trim()).toBe(tree)
  expect(await gitOk(root, ["log", "-1", "--format=%B", merge])).toBe("test: virtual merge\n\n")
  expect(await branchHead(root, "main")).toBe(side)
  expect(await statusClean(root)).toBe(true)
  const orphan = await commitTree(root, tree, [], "test: parentless")
  expect((await gitOk(root, ["rev-list", "--parents", "-n", "1", orphan])).trim()).toBe(orphan)
})

test("mergeTree reports conflicted paths verbatim and throws Git's diagnostics on failure", async () => {
  const { root } = await repository()
  // Quote, non-ASCII and newline bytes are C-quoted or split by Git's line output.
  const awkward = 'say "hi"\nü.txt'
  await writeFile(join(root, awkward), "base\n")
  const base = await commitAll(root, "test: awkward base")
  await writeFile(join(root, awkward), "main\n")
  const main = await commitAll(root, "test: main")
  await gitOk(root, ["checkout", "-q", "-b", "side", base])
  await writeFile(join(root, awkward), "side\n")
  const side = await commitAll(root, "test: side")
  const conflicted = await mergeTree(root, main, side)
  expect(conflicted.code).toBe(1)
  expect(conflicted.conflicts).toEqual([awkward])
  expect(await gitOk(root, ["cat-file", "-t", conflicted.tree])).toBe("tree\n")
  const clean = await mergeTree(root, base, side)
  expect(clean).toEqual({
    code: 0,
    tree: (await gitOk(root, ["rev-parse", `${side}^{tree}`])).trim(),
    conflicts: [],
  })
  const missing = "0".repeat(base.length)
  await expect(mergeTree(root, missing, side)).rejects.toThrow(
    `git merge-tree --write-tree --name-only -z ${missing} ${side} failed in ${root}:`,
  )
})

test("only the exact root local settings file is ignored by the cleanliness check", async () => {
  const { root } = await repository()
  await gitOk(root, ["add", ".git-hooks"])
  await gitOk(root, ["commit", "-qm", "test: track hooks"])
  await mkdir(join(root, ".makina"), { recursive: true })
  await writeFile(join(root, LOCAL_FACTORY_SETTINGS), "[models]\n")
  expect(await statusClean(root)).toBe(true)
  await writeFile(join(root, ".makina/other.toml"), "x\n")
  expect(await statusClean(root)).toBe(false)
  await rm(join(root, ".makina/other.toml"))
  await mkdir(join(root, "docs", ".makina"), { recursive: true })
  await writeFile(join(root, "docs/.makina/factory.toml"), "x\n")
  expect(await statusClean(root)).toBe(false)
  await rm(join(root, "docs"), { recursive: true })
  await mkdir(join(root, "x.makina"), { recursive: true })
  await writeFile(join(root, "x.makina/factory.toml.bak"), "x\n")
  expect(await statusClean(root)).toBe(false)
  await rm(join(root, "x.makina"), { recursive: true })
  expect(await statusClean(root)).toBe(true)
  await gitOk(root, ["mv", "tracked.txt", "renamed.txt"])
  expect(await statusClean(root)).toBe(false)
  await gitOk(root, ["mv", "renamed.txt", "tracked.txt"])
  // A tracked file moved onto the settings path is a real change, not local settings.
  await rm(join(root, LOCAL_FACTORY_SETTINGS))
  await gitOk(root, ["mv", "tracked.txt", LOCAL_FACTORY_SETTINGS])
  expect(await statusClean(root)).toBe(false)
})

test("inherited repository-locating variables cannot redirect host Git operations", async () => {
  const { root } = await repository()
  const { root: other } = await repository()
  const redirect = {
    [GIT_DIR_KEY]: join(other, ".git"),
    [GIT_INDEX_FILE_KEY]: join(other, ".git", "index"),
  }
  await withEnv(redirect, async () => {
    expect((await gitOk(root, ["rev-parse", "--absolute-git-dir"])).trim()).toBe(join(root, ".git"))
    await writeFile(join(root, "b.txt"), "new\n")
    await gitOk(root, ["add", "b.txt"])
    expect(await gitOk(other, ["diff", "--cached", "--name-only"])).toBe("")
  })
  expect(await gitOk(root, ["diff", "--cached", "--name-only"])).toBe("b.txt\n")
})

test("one read of HEAD and its branch answers as the two reads do, and defers to them where it cannot", async () => {
  const { root } = await repository()
  const onBranch = { head: await revParse(root, "HEAD"), branch: await currentBranch(root) }
  expect(await headAndBranch(root)).toEqual(onBranch)
  await gitOk(root, ["checkout", "-q", "--detach"])
  expect(await headAndBranch(root)).toEqual({ head: onBranch.head, branch: "" })
  await gitOk(root, ["checkout", "-q", "--orphan", "unborn"])
  expect(await headAndBranch(root)).toBeUndefined()
})

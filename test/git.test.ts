import { expect, test } from "bun:test"
import {
  chmod,
  lstat,
  mkdir,
  readdir,
  realpath,
  rm,
  stat,
  utimes,
  writeFile,
} from "node:fs/promises"
import { basename, dirname, join } from "node:path"
import { compareCodeUnits } from "../src/compare.ts"
import { errorMessage } from "../src/errorMessage.ts"
import { buildDirectory, fixtureScratchRoot } from "../src/execution.ts"
import { GIT_DIR_KEY, GIT_INDEX_FILE_KEY } from "../src/externalKeys.ts"
import { acquireAll, git, gitOk } from "../src/git.ts"
import {
  branchHead,
  checkoutAt,
  commonDirectoryAndOwner,
  gitCommonDir,
  isAncestor,
  owningCheckoutRoot,
  repositoryRoot,
  resolveRevision,
  revParse,
  tryRepositoryRoot,
} from "../src/gitRepository.ts"
import {
  diffNameOnly,
  hasStagedChanges,
  LOCAL_FACTORY_SETTINGS,
  statusClean,
  uncommittedPaths,
} from "../src/gitStatus.ts"
import { commitAll, commitTree, mergeTree, showIfPresent, writeBlob } from "../src/gitTree.ts"
import {
  listWorktrees,
  parseWorktreeListing,
  runCleanupSteps,
  serializedWorktree,
  withDisposableScratchCheckout,
  withDisposableWorktree,
} from "../src/gitWorktree.ts"
import { withEnv } from "./env.ts"
import {
  EXECUTABLE_MODE,
  initTestRepository,
  OWNER_ALL,
  scratchDirectories,
  UNDELETABLE_ENTRIES,
} from "./execution.ts"

/** Larger than a pipe buffer, so Git exiting without reading stdin raises EPIPE. */
const LARGE_INPUT_BYTES = 1_048_576
const SHORT_GIT_TIMEOUT_MS = 100
/** How long a background descendant keeps Git's inherited output open after Git exits. */
const DESCENDANT_HOLD_SECONDS = 5
/** A Git call settling on its own exit finishes far inside the descendant's hold. */
const SETTLE_BOUND_MS = 3000
const SHA1_HEX_LENGTH = 40
const MISSING_OBJECT = "0".repeat(SHA1_HEX_LENGTH)
const scratchDirectory = scratchDirectories("makina-git-")
/** How far into the future a touched file's stat data moves, so the index sees it as stale. */
const STALE_STAT_OFFSET_MS = 60_000

/** A committed repository whose post-checkout hook drops a marker into every new checkout. */
async function repository(): Promise<{ root: string; scratch: string }> {
  const parent = await scratchDirectory()
  const root = join(parent, "repository")
  await mkdir(join(root, ".git-hooks"), { recursive: true })
  await initTestRepository(root)
  await writeFile(join(root, "tracked.txt"), "base\n")
  await commitAll(root, "test: base")
  const hook = join(root, ".git-hooks", "post-checkout")
  await writeFile(hook, "#!/bin/sh\ntouch hook-provisioned\n")
  await chmod(hook, EXECUTABLE_MODE)
  await gitOk(root, ["config", "core.hooksPath", join(root, ".git-hooks")])
  return { root, scratch: join(parent, "scratch") }
}

async function registeredWorktrees(root: string): Promise<number> {
  return parseWorktreeListing(await listWorktrees(root)).length
}

test("checkoutAt requires the branch, the head when given, and a clean status", async () => {
  const root = await scratchDirectory()
  await initTestRepository(root)
  await writeFile(join(root, "tracked.txt"), "base\n")
  await commitAll(root, "test: base")
  const head = await revParse(root, "HEAD")
  expect(await checkoutAt(root, { branch: "main", head })).toBe(true)
  expect(await checkoutAt(root, { branch: "main" })).toBe(true)
  expect(await checkoutAt(root, { branch: "other", head })).toBe(false)
  expect(await checkoutAt(root, { branch: "main", head: MISSING_OBJECT })).toBe(false)
  await writeFile(join(root, "tracked.txt"), "dirty\n")
  expect(await checkoutAt(root, { branch: "main", head })).toBe(false)
})

test("parseWorktreeListing reads paths with newlines, branches and prunable registrations", async () => {
  const { root, scratch } = await repository()
  const multiline = join(scratch, "line\nbreak")
  const gone = join(scratch, "gone")
  await gitOk(root, ["worktree", "add", "-q", "-b", "feature", multiline])
  await gitOk(root, ["worktree", "add", "-q", "--detach", gone])
  await rm(gone, { recursive: true, force: true })
  expect(parseWorktreeListing(await listWorktrees(root))).toEqual([
    { path: await realpath(root), branch: "refs/heads/main", prunable: false },
    { path: gone, prunable: true },
    { path: multiline, branch: "refs/heads/feature", prunable: false },
  ])
  // A bare prunable field (no reason) also marks the registration prunable.
  expect(parseWorktreeListing("worktree /a\0detached\0prunable\0\0")).toEqual([
    { path: "/a", prunable: true },
  ])
})

test("a disposable checkout never runs checkout hooks and leaves nothing registered", async () => {
  const { root, scratch } = await repository()
  const seen = await withDisposableWorktree(
    root,
    { ref: "HEAD", directory: scratch },
    async (directory) => ({
      tracked: await Bun.file(join(directory, "tracked.txt")).text(),
      hooked: await Bun.file(join(directory, "hook-provisioned")).exists(),
      registered: await registeredWorktrees(root),
    }),
  )
  expect(seen).toEqual({ tracked: "base\n", hooked: false, registered: 2 })
  expect(await registeredWorktrees(root)).toBe(1)
  expect(await Bun.file(join(scratch, "tracked.txt")).exists()).toBe(false)
})

test("a failed add rejects without running work and leaves no registered worktree", async () => {
  const { root, scratch } = await repository()
  let ran = false
  await expect(
    withDisposableWorktree(root, { ref: "refs/heads/absent", directory: scratch }, () => {
      ran = true
      return Promise.resolve()
    }),
  ).rejects.toThrow()
  expect(ran).toBe(false)
  expect(await registeredWorktrees(root)).toBe(1)
  expect(await Bun.file(join(scratch, "tracked.txt")).exists()).toBe(false)
})

test("failed work still removes the checkout and keeps its own error", async () => {
  const { root, scratch } = await repository()
  const failures: string[] = []
  await expect(
    withDisposableWorktree(
      root,
      { ref: "HEAD", directory: scratch, onCleanupFailure: (step) => failures.push(step) },
      () => Promise.reject(new Error("work failed")),
    ),
  ).rejects.toThrow("work failed")
  expect(failures).toEqual([])
  expect(await registeredWorktrees(root)).toBe(1)
})

test("a scratch checkout lives in fresh scratch and deletes it on every exit", async () => {
  const { root } = await repository()
  const failures: string[] = []
  const onCleanupFailure = (step: string) => failures.push(step)
  const checkouts: string[] = []
  const value = await withDisposableScratchCheckout(
    root,
    { ref: "HEAD", name: "probe", onCleanupFailure },
    async (directory) => {
      checkouts.push(directory)
      return await Bun.file(join(directory, "tracked.txt")).text()
    },
  )
  const failure = new Error("work failed")
  await expect(
    withDisposableScratchCheckout(
      root,
      { ref: "HEAD", name: "probe", onCleanupFailure },
      (directory) => {
        checkouts.push(directory)
        return Promise.reject(failure)
      },
    ),
  ).rejects.toBe(failure)
  expect(value).toBe("base\n")
  expect(failures).toEqual([])
  expect(checkouts.map((directory) => basename(directory))).toEqual(["probe", "probe"])
  // Each run gets its own scratch directory, and both are gone afterwards.
  expect(new Set(checkouts.map((directory) => dirname(directory))).size).toBe(2)
  const scratchLeft = await Promise.all(
    checkouts.map((directory) =>
      lstat(dirname(directory)).then(
        () => true,
        () => false,
      ),
    ),
  )
  expect(scratchLeft).toEqual([false, false])
  // Neither checkout's unique build output outlives it.
  const buildLeft = await Promise.all(
    checkouts.map((directory) =>
      lstat(buildDirectory(directory)).then(
        () => true,
        () => false,
      ),
    ),
  )
  expect(buildLeft).toEqual([false, false])
  expect(await registeredWorktrees(root)).toBe(1)
})

test("a failed scratch deletion is reported by name and keeps the work's result", async () => {
  const { root } = await repository()
  const failures: string[] = []
  const locked: string[] = []
  try {
    const value = await withDisposableScratchCheckout(
      root,
      { ref: "HEAD", name: "probe", onCleanupFailure: (step) => failures.push(step) },
      async (directory) => {
        const entry = join(dirname(directory), "locked")
        await mkdir(entry)
        await writeFile(join(entry, "pinned.txt"), "pinned\n")
        await chmod(entry, UNDELETABLE_ENTRIES)
        locked.push(entry)
        return "result"
      },
    )
    expect(value).toBe("result")
    expect(failures).toEqual(["delete scratch"])
    expect(await registeredWorktrees(root)).toBe(1)
  } finally {
    await Promise.all(
      locked.map(async (entry) => {
        await chmod(entry, OWNER_ALL)
        await rm(dirname(entry), { recursive: true, force: true })
      }),
    )
  }
})

test("worktree mutations run strictly in series and a failure does not block the queue", async () => {
  const order: string[] = []
  let release: () => void = () => undefined
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const first = serializedWorktree(async () => {
    await gate
    order.push("first")
    throw new Error("first failed")
  })
  const second = serializedWorktree(() => {
    order.push("second")
    return Promise.resolve("second done")
  })
  release()
  await expect(first).rejects.toThrow("first failed")
  expect(await second).toBe("second done")
  expect(order).toEqual(["first", "second"])
})

test("untracked root host run state is local, while tracked or look-alike state still dirties", async () => {
  const { root } = await repository()
  await gitOk(root, ["add", ".git-hooks"])
  await gitOk(root, ["commit", "-qm", "test: track hooks"])
  expect(await statusClean(root)).toBe(true)
  const lock = join(root, ".makina", "factory", "0001-plan", "run.lock")
  await mkdir(join(root, ".makina", "factory", "0001-plan"), { recursive: true })
  await writeFile(lock, "{}\n")
  await writeFile(join(root, ".makina", "factory.toml"), 'base_branch = "main"\n')
  expect(await statusClean(root)).toBe(true)
  // A look-alike sibling and a nested copy are ordinary untracked changes.
  await writeFile(join(root, ".makina", "factory-notes"), "user data\n")
  expect(await statusClean(root)).toBe(false)
  await rm(join(root, ".makina", "factory-notes"))
  await mkdir(join(root, "sub", ".makina", "factory"), { recursive: true })
  await writeFile(join(root, "sub", ".makina", "factory", "state.json"), "{}\n")
  expect(await statusClean(root)).toBe(false)
  await rm(join(root, "sub"), { recursive: true })
  // Committed run state is tracked content, so editing it is a real change.
  await gitOk(root, ["add", "-f", "--", lock])
  await gitOk(root, ["commit", "-qm", "test: track run state"])
  expect(await statusClean(root)).toBe(true)
  await writeFile(lock, "changed\n")
  expect(await statusClean(root)).toBe(false)
})

test("a host status read never rewrites the index, so it cannot hold a concurrent commit's lock", async () => {
  const { root } = await repository()
  const tracked = join(root, "tracked.txt")
  await writeFile(tracked, "content\n")
  await gitOk(root, ["add", "tracked.txt"])
  await gitOk(root, ["commit", "-qm", "test: track a file"])
  // Newer stat data makes the index stale, which an optional-lock refresh would rewrite.
  const later = new Date(Date.now() + STALE_STAT_OFFSET_MS)
  await utimes(tracked, later, later)
  const index = join(root, ".git", "index")
  const before = await stat(index)
  await statusClean(root)
  const after = await stat(index)
  expect([after.ino, after.mtimeMs]).toEqual([before.ino, before.mtimeMs])
})

test("resolveRevision names an existing object and leaves a missing one undefined", async () => {
  const { root } = await repository()
  expect(await resolveRevision(root, "HEAD")).toBe(await revParse(root, "HEAD"))
  expect(await resolveRevision(root, `${MISSING_OBJECT}^{commit}`)).toBeUndefined()
  expect(await resolveRevision(root, "MERGE_HEAD")).toBeUndefined()
})

test("a linked factory worktree resolves to the checkout that owns its factory state", async () => {
  const { root } = await repository()
  const canonical = await realpath(root)
  const worktree = join(root, ".makina", "factory", "0001-owned", "wt", "task")
  await mkdir(dirname(worktree), { recursive: true })
  await gitOk(root, ["worktree", "add", "-q", "-b", "owned-task", worktree])
  expect(await tryRepositoryRoot(worktree)).toBe(
    join(canonical, ".makina", "factory", "0001-owned", "wt", "task"),
  )
  expect(await owningCheckoutRoot(worktree)).toBe(canonical)
  await mkdir(join(root, "a"), { recursive: true })
  expect(await owningCheckoutRoot(join(root, "a"))).toBe(canonical)
  const outside = await scratchDirectory()
  const outsideMessage = await owningFailure(outside)
  expect(outsideMessage).toContain(
    `git rev-parse --path-format=absolute --git-common-dir failed in ${outside}`,
  )
  expect(outsideMessage).not.toContain("refused:")
})

/** The message `owningCheckoutRoot` rejects with for `cwd`; a resolved call fails the test. */
async function owningFailure(cwd: string): Promise<string> {
  try {
    await owningCheckoutRoot(cwd)
  } catch (error) {
    return errorMessage(error)
  }
  throw new Error(`owningCheckoutRoot resolved for ${cwd}`)
}

test("a bare repository answers the common-directory query without a work tree, so its owner is refused by name", async () => {
  const bare = join(await scratchDirectory(), "bare.git")
  await gitOk(dirname(bare), ["init", "-q", "--bare", bare])
  expect(await owningFailure(bare)).toBe(`refused: ${bare} is not a git repository`)
})

/** A repository whose Git directory lies outside its main working tree, with one linked checkout under the main tree. */
async function separateGitDirectory(): Promise<{ main: string; gitDir: string; linked: string }> {
  const base = await realpath(await scratchDirectory())
  const main = join(base, "main")
  const gitDir = join(base, "git-dir")
  await mkdir(main)
  await gitOk(main, ["init", "-q", "--separate-git-dir", gitDir])
  await gitOk(main, ["config", "user.email", "test@example.invalid"])
  await gitOk(main, ["config", "user.name", "test"])
  await gitOk(main, ["config", "commit.gpgsign", "false"])
  await writeFile(join(main, "README"), "readme\n")
  await commitAll(main, "test: init")
  const linked = join(main, ".makina", "factory", "0003-sep", "wt", "task")
  await mkdir(dirname(linked), { recursive: true })
  await gitOk(main, ["worktree", "add", "-q", "--detach", linked])
  return { main, gitDir, linked }
}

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

/** A main working tree whose separate Git directory is `base/store/.git`, with one linked checkout under it. */
async function separateDotGitDirectory(): Promise<{
  main: string
  gitDir: string
  linked: string
}> {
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
  const linked = join(main, ".makina", "factory", "0004-named", "wt", "task")
  await mkdir(dirname(linked), { recursive: true })
  await gitOk(main, ["worktree", "add", "-q", "--detach", linked])
  return { main, gitDir, linked }
}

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

/** The message `commonDirectoryAndOwner` rejects with for `cwd`; a resolved call fails the test. */
async function commonFailure(cwd: string): Promise<string> {
  try {
    await commonDirectoryAndOwner(cwd)
  } catch (error) {
    return errorMessage(error)
  }
  throw new Error(`commonDirectoryAndOwner resolved for ${cwd}`)
}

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
  expect(message).toContain("not a git repository")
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

test("a Git invocation failure names its arguments and directory", async () => {
  const missing = join(fixtureScratchRoot(), "makina-git-missing-directory")
  const failure = git(missing, ["status", "--porcelain"])
  await expect(failure).rejects.toThrow(`git status --porcelain failed in ${missing}`)
  await expect(failure).rejects.toHaveProperty("cause")
})

test("a failing Git exit with no diagnostics still names its exit code", async () => {
  const { root } = await repository()
  await expect(gitOk(root, ["diff", "--quiet", "HEAD", "--", "tracked.txt"])).resolves.toBe("")
  await writeFile(join(root, "tracked.txt"), "changed\n")
  await expect(gitOk(root, ["diff", "--quiet", "HEAD", "--", "tracked.txt"])).rejects.toThrow(
    `git diff --quiet HEAD -- tracked.txt failed in ${root}: exit 1`,
  )
})

test("git input that Git exits without reading is not an error; its exit status decides", async () => {
  const { root } = await repository()
  const input = "x".repeat(LARGE_INPUT_BYTES)
  const result = await git(root, ["rev-parse", "HEAD"], { input })
  expect(result.code).toBe(0)
  expect(result.stdout.trim()).toBe(
    await gitOk(root, ["rev-parse", "HEAD"]).then((out) => out.trim()),
  )
  expect((await git(root, ["cat-file", "-e", MISSING_OBJECT], { input })).code).not.toBe(0)
})

test("a Git call settles on its own exit even while a descendant still holds its output", async () => {
  const { root } = await repository()
  // The alias's shell exits at once, leaving a background sleep that inherited Git's output:
  // a pipe would stay open until the sleep ends, but the reaped exit decides completion.
  const alias = `alias.held=!sleep ${DESCENDANT_HOLD_SECONDS} & printf done`
  const started = performance.now()
  const result = await git(root, ["-c", alias, "held"])
  expect(performance.now() - started).toBeLessThan(SETTLE_BOUND_MS)
  expect(result).toEqual({ code: 0, stdout: "done", stderr: "" })
})

test("a bounded git invocation rejects with a timeout instead of waiting for its input", async () => {
  const { root } = await repository()
  await expect(
    git(root, ["cat-file", "--batch"], { timeoutMs: SHORT_GIT_TIMEOUT_MS }),
  ).rejects.toThrow(`git cat-file --batch timed out after ${SHORT_GIT_TIMEOUT_MS}ms in ${root}`)
})

test("every linked worktree reports one absolute common Git directory, refused outside a repository", async () => {
  const { root, scratch } = await repository()
  const linked = join(scratch, "linked")
  await gitOk(root, ["worktree", "add", "-q", "-b", "linked", linked])
  const common = await realpath(join(root, ".git"))
  expect(await realpath(await gitCommonDir(root))).toBe(common)
  expect(await realpath(await gitCommonDir(linked))).toBe(common)
  expect(await gitCommonDir(linked)).toBe(await gitCommonDir(root))
  expect((await gitCommonDir(root)).endsWith("\n")).toBe(false)
  const outside = await scratchDirectory()
  await expect(gitCommonDir(outside)).rejects.toThrow("--git-common-dir failed in")
})

test("a branch head resolves through refs/heads, never a same-named tag, and refuses a missing branch", async () => {
  const { root } = await repository()
  const base = await revParse(root, "HEAD")
  await gitOk(root, ["branch", "plan/shadowed"])
  await gitOk(root, ["commit", "-q", "--allow-empty", "-m", "test: tagged"])
  const tagged = await revParse(root, "HEAD")
  await gitOk(root, ["tag", "plan/shadowed", tagged])
  expect(await branchHead(root, "plan/shadowed")).toBe(base)
  await expect(branchHead(root, "plan/absent")).rejects.toThrow(
    "refused: no local branch refs/heads/plan/absent",
  )
})

test("an optional revision read separates an absent path from a failing read, and blobs round-trip", async () => {
  const { root } = await repository()
  expect(await showIfPresent(root, "HEAD", "tracked.txt")).toBe("base\n")
  expect(await showIfPresent(root, "HEAD", "absent.txt")).toBeUndefined()
  // A missing revision is a Git failure, never an absent path.
  await expect(showIfPresent(root, MISSING_OBJECT, "tracked.txt")).rejects.toThrow()
  const blob = await writeBlob(root, "written\n")
  expect(await gitOk(root, ["cat-file", "blob", blob])).toBe("written\n")
})

test("cleanup steps run in order and each failure is reported without skipping the rest", async () => {
  const events: string[] = []
  await runCleanupSteps(
    [
      ["first", () => Promise.resolve(events.push("first"))],
      ["second", () => Promise.reject(new Error("second broke"))],
      ["third", () => Promise.resolve(events.push("third"))],
    ],
    (step, error) => events.push(`${step} failed: ${(error as Error).message}`),
  )
  expect(events).toEqual(["first", "second failed: second broke", "third"])
})

test("acquireAll releases every acquired resource and rethrows the first failure when any acquisition fails", async () => {
  const released: string[] = []
  const first = new Error("first")
  const release = (value: string) => {
    released.push(value)
    if (value === "b") {
      return Promise.reject(new Error("release failure is tolerated"))
    }
    return Promise.resolve()
  }
  await expect(
    acquireAll(
      [
        Promise.resolve("a"),
        Promise.reject(first),
        Promise.resolve("b"),
        Promise.reject(new Error("second")),
      ],
      release,
    ),
  ).rejects.toBe(first)
  expect(released).toEqual(["a", "b"])
  released.length = 0
  const acquired = await acquireAll([Promise.resolve("x"), Promise.resolve("y")], release)
  expect(acquired).toEqual(["x", "y"])
  expect(released).toEqual([])
})

test("diffNameOnly keeps whitespace and newline filenames literal and honors extra flags", async () => {
  const { root } = await repository()
  const odd = " spaced\nname.txt"
  await writeFile(join(root, odd), "odd\n")
  await gitOk(root, ["add", "--", odd])
  await gitOk(root, ["mv", "tracked.txt", "moved.txt"])
  const staged = await diffNameOnly(root, ["--cached", "--no-renames", "HEAD"])
  expect(staged.toSorted(compareCodeUnits)).toEqual(
    [odd, "moved.txt", "tracked.txt"].toSorted(compareCodeUnits),
  )
  expect(await diffNameOnly(root, ["--cached", "--diff-filter=U"])).toEqual([])
})

test("hasStagedChanges reports only index changes under the named path", async () => {
  const { root } = await repository()
  await mkdir(join(root, "record"))
  await writeFile(join(root, "record", "PLAN.md"), "plan\n")
  expect(await hasStagedChanges(root, "record")).toBe(false)
  await writeFile(join(root, "tracked.txt"), "changed\n")
  await gitOk(root, ["add", "tracked.txt"])
  expect(await hasStagedChanges(root, "record")).toBe(false)
  await gitOk(root, ["add", "--", "record"])
  expect(await hasStagedChanges(root, "record")).toBe(true)
})

test("uncommitted paths are listed NUL-delimited, untracked and spaced names included", async () => {
  const root = await scratchDirectory()
  await initTestRepository(root)
  await writeFile(join(root, "tracked.ts"), "one\n")
  await commitAll(root, "test: tracked baseline")
  await writeFile(join(root, "tracked.ts"), "two\n")
  await writeFile(join(root, "new file é.ts"), "new\n")
  await mkdir(join(root, "nested"), { recursive: true })
  await writeFile(join(root, "nested", "inner.ts"), "inner\n")
  const listed = await uncommittedPaths(root)
  expect(listed.toSorted(compareCodeUnits)).toEqual(
    ["new file é.ts", "nested/inner.ts", "tracked.ts"].toSorted(compareCodeUnits),
  )
})

import { afterEach, expect, test } from "bun:test"
import { chmod, lstat, mkdir, realpath, rm, stat, utimes, writeFile } from "node:fs/promises"
import { basename, dirname, join } from "node:path"
import { buildDirectory } from "../src/execution.ts"
import { gitOk } from "../src/git.ts"
import {
  checkoutAt,
  owningCheckoutRoot,
  resolveRevision,
  revParse,
  tryRepositoryRoot,
} from "../src/gitRepository.ts"
import { statusClean } from "../src/gitStatus.ts"
import { commitAll } from "../src/gitTree.ts"
import {
  listWorktrees,
  parseWorktreeListing,
  serializedWorktree,
  withDisposableScratchCheckout,
  withDisposableWorktree,
} from "../src/gitWorktree.ts"
import { initTestRepository, OWNER_ALL, removeFixtures, UNDELETABLE_ENTRIES } from "./execution.ts"
import {
  gitDirectories,
  MISSING_OBJECT,
  owningFailure,
  registeredWorktrees,
  repository,
  STALE_STAT_OFFSET_MS,
  scratchDirectory,
} from "./gitFixtures.ts"

afterEach(() => removeFixtures(gitDirectories.splice(0)))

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

test("a bare repository answers the common-directory query without a work tree, so its owner is refused by name", async () => {
  const bare = join(await scratchDirectory(), "bare.git")
  await gitOk(dirname(bare), ["init", "-q", "--bare", bare])
  expect(await owningFailure(bare)).toBe(`refused: ${bare} is not a git repository`)
})

import { afterEach, expect, test } from "bun:test"
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { gitOk, serializedWorktree, withDisposableWorktree } from "../src/git.ts"

/** Owner-executable hook permissions. */
const EXECUTABLE_MODE = 0o755
const roots: string[] = []

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

/** A committed repository whose post-checkout hook drops a marker into every new checkout. */
async function repository(): Promise<{ root: string; scratch: string }> {
  const parent = await mkdtemp(join(tmpdir(), "makina-git-"))
  roots.push(parent)
  const root = join(parent, "repository")
  await mkdir(join(root, ".git-hooks"), { recursive: true })
  await gitOk(root, ["init", "-q", "-b", "main"])
  await gitOk(root, ["config", "user.name", "test"])
  await gitOk(root, ["config", "user.email", "test@example.invalid"])
  await writeFile(join(root, "tracked.txt"), "base\n")
  await gitOk(root, ["add", "tracked.txt"])
  await gitOk(root, ["commit", "-qm", "test: base"])
  const hook = join(root, ".git-hooks", "post-checkout")
  await writeFile(hook, "#!/bin/sh\ntouch hook-provisioned\n")
  await chmod(hook, EXECUTABLE_MODE)
  await gitOk(root, ["config", "core.hooksPath", join(root, ".git-hooks")])
  return { root, scratch: join(parent, "scratch") }
}

async function registeredWorktrees(root: string): Promise<number> {
  const listing = await gitOk(root, ["worktree", "list", "--porcelain", "-z"])
  return listing.split("\0").filter((field) => field.startsWith("worktree ")).length
}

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

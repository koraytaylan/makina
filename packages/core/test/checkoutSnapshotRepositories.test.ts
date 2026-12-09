/** A snapshot reads a repository inside a checkout as plain files, whether it is untracked or the index records it. */
import { expect, test } from "bun:test"
import { mkdir, rm, symlink, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { checkoutSnapshot, checkoutState } from "../src/checkoutSnapshot.ts"
import { gitOk } from "../src/git.ts"
import { statusClean } from "../src/gitStatus.ts"
import { commitAll } from "../src/gitTree.ts"
import { registerCheckoutFixtures } from "./checkoutSnapshotFixtures.ts"
import { initTestRepository } from "./execution.ts"

const { repository, scratchDirectory } = registerCheckoutFixtures()

/** A repository with one commit at `directory`, which ignores its own `built/` directory. */
async function innerRepository(directory: string): Promise<void> {
  await mkdir(directory)
  await initTestRepository(directory)
  await writeFile(join(directory, ".gitignore"), "built/\n")
  await writeFile(join(directory, "inner.txt"), "one\n")
  await commitAll(directory, "test: inner")
}

/** `root` with a repository at `vendor` that its index records and its HEAD commit holds. */
async function recordedRepository(root: string): Promise<string> {
  const vendor = join(root, "vendor")
  await innerRepository(vendor)
  await gitOk(root, ["add", "vendor"])
  await gitOk(root, ["commit", "-q", "-m", "test: record the repository"])
  return vendor
}

test("an untracked repository's own configuration and the files it ignores are part of the snapshot", async () => {
  const root = await repository()
  const vendor = join(root, "vendor")
  await innerRepository(vendor)
  const made = await checkoutSnapshot(root)
  expect(await checkoutSnapshot(root)).toBe(made)
  await gitOk(vendor, ["config", "core.fsmonitor", "/bin/true"])
  const configured = await checkoutSnapshot(root)
  expect(configured).not.toBe(made)
  await mkdir(join(vendor, "built"))
  await writeFile(join(vendor, "built", "output"), "built\n")
  expect(await checkoutSnapshot(root)).not.toBe(configured)
})

test("a recorded repository that is checked out leaves the checkout clean, and each change inside it changes the snapshot", async () => {
  const root = await repository()
  const vendor = await recordedRepository(root)
  const recorded = await checkoutState(root)
  expect(recorded.clean).toBe(true)
  expect((await checkoutState(root)).snapshot).toBe(recorded.snapshot)
  await writeFile(join(vendor, "inner.txt"), "two\n")
  const edited = await checkoutSnapshot(root)
  expect(edited).not.toBe(recorded.snapshot)
  await writeFile(join(vendor, "inner.txt"), "six\n")
  const editedAgain = await checkoutSnapshot(root)
  expect(editedAgain).not.toBe(edited)
  await mkdir(join(vendor, "built"))
  await writeFile(join(vendor, "built", "output"), "built\n")
  expect(await checkoutSnapshot(root)).not.toBe(editedAgain)
})

test("a recorded repository checked out at another commit makes the checkout dirty", async () => {
  const root = await repository()
  const vendor = await recordedRepository(root)
  await writeFile(join(vendor, "inner.txt"), "two\n")
  await commitAll(vendor, "test: inner again")
  expect(await statusClean(root)).toBe(false)
  expect((await checkoutState(root)).clean).toBe(false)
})

test("a file in the directory of a recorded repository that is not checked out changes the snapshot", async () => {
  const root = await repository()
  const vendor = await recordedRepository(root)
  await rm(vendor, { recursive: true })
  await mkdir(vendor)
  const emptied = await checkoutState(root)
  expect(emptied.clean).toBe(true)
  // Git reports nothing that lies at a recorded repository's path, as untracked or otherwise.
  await writeFile(join(vendor, "loose.txt"), "loose\n")
  expect(await statusClean(root)).toBe(true)
  expect(await checkoutSnapshot(root)).not.toBe(emptied.snapshot)
})

test("a link inside a repository in the checkout is recorded and never followed", async () => {
  const root = await repository()
  const outside = await scratchDirectory()
  await writeFile(join(outside, "secret"), "one\n")
  const vendor = join(root, "vendor")
  await innerRepository(vendor)
  await symlink(outside, join(vendor, "linked"))
  const linked = await checkoutSnapshot(root)
  await writeFile(join(outside, "secret"), "two\n")
  expect(await checkoutSnapshot(root)).toBe(linked)
  await rm(join(vendor, "linked"))
  await symlink(join(outside, "secret"), join(vendor, "linked"))
  expect(await checkoutSnapshot(root)).not.toBe(linked)
})

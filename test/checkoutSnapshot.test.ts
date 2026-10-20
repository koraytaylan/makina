import { afterEach, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { lstat, mkdtemp, readFile, rename, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  checkoutState,
  hashRegularFile,
  RegularFileMismatchError,
  restoreCheckout,
  sameCheckout,
  snapshotEntry,
} from "../src/checkoutSnapshot.ts"
import { gitOk, revParse } from "../src/git.ts"

const roots: string[] = []
const IDENTITY = ["-c", "user.name=test", "-c", "user.email=test@example.invalid"]

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

async function commitAll(root: string, message: string): Promise<void> {
  await gitOk(root, ["add", "-A"])
  await gitOk(root, [...IDENTITY, "commit", "-q", "--no-verify", "-m", message])
}

async function repository(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "makina-checkout-state-"))
  roots.push(root)
  await gitOk(root, ["init", "-q", "-b", "main"])
  await writeFile(join(root, ".gitignore"), "out/\n")
  await writeFile(join(root, "input"), "original\n")
  await commitAll(root, "test: seed the checkout")
  return root
}

/** Commit an edit, leave an untracked file and ignored output behind. */
async function mutate(root: string): Promise<void> {
  await writeFile(join(root, "input"), "changed\n")
  await commitAll(root, "test: mutate the checkout")
  await writeFile(join(root, "stray"), "untracked\n")
  await gitOk(root, ["checkout", "-q", "-b", "elsewhere"])
}

test("a clean branch checkout is restored exactly while ignored output survives", async () => {
  const root = await repository()
  const before = await checkoutState(root)
  expect(before).toMatchObject({ branch: "main", clean: true })
  await mutate(root)
  await Bun.write(join(root, "out", "build"), "artifact\n")
  expect(sameCheckout(before, await checkoutState(root))).toBe(false)
  expect(await restoreCheckout(root, before, { allowDetached: false })).toBe(true)
  expect(sameCheckout(before, await checkoutState(root))).toBe(true)
  expect(await readFile(join(root, "input"), "utf8")).toBe("original\n")
  expect(await readFile(join(root, "out", "build"), "utf8")).toBe("artifact\n")
})

test("a detached checkout is restored only when detached restores are allowed", async () => {
  const root = await repository()
  await gitOk(root, ["checkout", "-q", "--detach"])
  const before = await checkoutState(root)
  expect(before.branch).toBe("")
  await mutate(root)
  const moved = await revParse(root, "HEAD")
  expect(await restoreCheckout(root, before, { allowDetached: false })).toBe(false)
  // A refused restore leaves the mutated checkout untouched for the caller to report.
  expect(await revParse(root, "HEAD")).toBe(moved)
  expect(await restoreCheckout(root, before, { allowDetached: true })).toBe(true)
  expect(sameCheckout(before, await checkoutState(root))).toBe(true)
})

test("a restore that cannot reach the recorded branch reports failure", async () => {
  const root = await repository()
  const before = { ...(await checkoutState(root)), branch: "missing-branch" }
  expect(await restoreCheckout(root, before, { allowDetached: true })).toBe(false)
})

test("hashRegularFile streams one regular file's length and SHA-256 digest", async () => {
  const root = await repository()
  const path = join(root, "input")
  const result = await hashRegularFile(path, { expected: await lstat(path) })
  expect(result.bytes).toBe("original\n".length)
  expect(result.digest.toString("hex")).toBe(
    createHash("sha256").update("original\n").digest("hex"),
  )
  expect(result.info.isFile()).toBe(true)
})

test("hashRegularFile refuses links, FIFOs, swapped files and aborts", async () => {
  const root = await repository()
  const path = join(root, "input")
  const original = await lstat(path)
  await symlink(path, join(root, "link"))
  await expect(hashRegularFile(join(root, "link"))).rejects.toMatchObject({ code: "ELOOP" })
  const fifo = join(root, "fifo")
  Bun.spawnSync(["mkfifo", fifo])
  await expect(hashRegularFile(fifo)).rejects.toBeInstanceOf(RegularFileMismatchError)
  // The replacement exists before the original is replaced, so its inode differs.
  await writeFile(join(root, "replacement"), "original\n")
  await rename(join(root, "replacement"), path)
  await expect(hashRegularFile(path, { expected: original })).rejects.toBeInstanceOf(
    RegularFileMismatchError,
  )
  const controller = new AbortController()
  controller.abort(new Error("stopped"))
  await expect(hashRegularFile(path, { signal: controller.signal })).rejects.toThrow("stopped")
})

test("snapshotEntry maps a vanished file, link and FIFO to their entries", async () => {
  const root = await repository()
  await symlink("input", join(root, "link"))
  Bun.spawnSync(["mkfifo", join(root, "fifo")])
  expect(await snapshotEntry(root, "gone")).toEqual({ path: "gone", kind: "missing" })
  expect((await snapshotEntry(root, "link")).kind).toBe("symlink")
  expect((await snapshotEntry(root, "fifo")).kind).toBe("special")
  const file = await snapshotEntry(root, "input")
  expect(file).toMatchObject({ kind: "file", bytes: "original\n".length })
  expect(file.digest).toBe(createHash("sha256").update("original\n").digest("hex"))
})

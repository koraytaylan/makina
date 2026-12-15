import { expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { lstat, mkdir, readFile, rename, rm, symlink, writeFile } from "node:fs/promises"
import { join } from "node:path"
import {
  checkoutSnapshot,
  checkoutState,
  contentIdentity,
  frameUntrackedEntries,
  restoreCheckout,
  sameCheckout,
} from "../src/checkoutSnapshot.ts"
import { git, gitOk } from "../src/git.ts"
import { revParse } from "../src/gitRepository.ts"
import { trackedWorktreePaths } from "../src/gitStatus.ts"
import { commitAll } from "../src/gitTree.ts"
import {
  frameRecord,
  hashRegularFile,
  RegularFileMismatchError,
  snapshotEntry,
} from "../src/snapshotEntries.ts"
import { registerCheckoutFixtures } from "./checkoutSnapshotFixtures.ts"

const { repository } = registerCheckoutFixtures()
/** The six checkout states the snapshot test tells apart. */
const UNIQUE_SNAPSHOTS = 6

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

test("a checkout that was dirty before is never restored", async () => {
  const root = await repository()
  await writeFile(join(root, "input"), "uncommitted work\n")
  const before = await checkoutState(root)
  expect(before).toMatchObject({ branch: "main", clean: false })
  await mutate(root)
  const moved = await revParse(root, "HEAD")
  expect(await restoreCheckout(root, before, { allowDetached: true })).toBe(false)
  // The refusal leaves the mutated checkout, including its untracked file, untouched.
  expect(await revParse(root, "HEAD")).toBe(moved)
  expect((await checkoutState(root)).branch).toBe("elsewhere")
  expect(await readFile(join(root, "stray"), "utf8")).toBe("untracked\n")
})

test("a restore that cannot reach the recorded branch reports failure", async () => {
  const root = await repository()
  const before = { ...(await checkoutState(root)), branch: "missing-branch" }
  expect(await restoreCheckout(root, before, { allowDetached: true })).toBe(false)
})

test("hashRegularFile returns the full length and SHA-256 digest of a large binary file", async () => {
  const path = join(await repository(), "input")
  const binaryBytes = 1_048_576
  const content = Buffer.alloc(binaryBytes, "a\0b")
  await writeFile(path, content)
  const result = await hashRegularFile(path, { expected: await lstat(path) })
  expect(result.bytes).toBe(content.length)
  expect(result.digest.toString("hex")).toBe(createHash("sha256").update(content).digest("hex"))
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
  // A parent replaced by a file vanished the entry just as a deleted one did.
  expect(await snapshotEntry(root, "input/child")).toEqual({ path: "input/child", kind: "missing" })
})

test("frameUntrackedEntries frames the sorted count and entries, visiting each after its record", async () => {
  const root = await repository()
  await writeFile(join(root, "b.txt"), "second\n")
  await writeFile(join(root, "a.txt"), "first\n")
  await symlink("a.txt", join(root, "link"))
  const visited: string[] = []
  const hash = createHash("sha256")
  await frameUntrackedEntries(hash, root, (path, entry) => {
    visited.push(`${path}:${entry.kind}`)
  })
  const expected = createHash("sha256")
  const paths = ["a.txt", "b.txt", "link"]
  frameRecord(expected, String(paths.length))
  const entries = await Promise.all(paths.map((path) => snapshotEntry(root, path)))
  for (const entry of entries) {
    frameRecord(expected, JSON.stringify(entry))
  }
  expect(hash.digest("hex")).toBe(expected.digest("hex"))
  expect(visited).toEqual(["a.txt:file", "b.txt:file", "link:symlink"])
})

test("a refusing visitor aborts frameUntrackedEntries after framing the refused entry", async () => {
  const root = await repository()
  await writeFile(join(root, "a.txt"), "first\n")
  await writeFile(join(root, "b.txt"), "second\n")
  const hash = createHash("sha256")
  await expect(
    frameUntrackedEntries(hash, root, (path) => {
      if (path === "b.txt") {
        throw new Error(`refused: ${path}`)
      }
    }),
  ).rejects.toThrow("refused: b.txt")
  const expected = createHash("sha256")
  frameRecord(expected, "2")
  const entries = await Promise.all(["a.txt", "b.txt"].map((path) => snapshotEntry(root, path)))
  for (const entry of entries) {
    frameRecord(expected, JSON.stringify(entry))
  }
  expect(hash.digest("hex")).toBe(expected.digest("hex"))
})

test("a snapshot tells staged from unstaged, sees untracked bytes and returns once restored", async () => {
  const root = await repository()
  const clean = await checkoutSnapshot(root)
  expect(await checkoutSnapshot(root)).toBe(clean)
  await writeFile(join(root, "input"), "changed\n")
  const unstaged = await checkoutSnapshot(root)
  await gitOk(root, ["add", "input"])
  const staged = await checkoutSnapshot(root)
  await writeFile(join(root, "input"), "changed again\n")
  const both = await checkoutSnapshot(root)
  await gitOk(root, ["reset", "-q", "--hard"])
  expect(await checkoutSnapshot(root)).toBe(clean)
  await writeFile(join(root, "new.txt"), "one\n")
  const untracked = await checkoutSnapshot(root)
  await writeFile(join(root, "new.txt"), "two\n")
  const edited = await checkoutSnapshot(root)
  expect(new Set([clean, unstaged, staged, both, untracked, edited]).size).toBe(UNIQUE_SNAPSHOTS)
})

test("content identity follows the work, not its commits or the excluded tree", async () => {
  const root = await repository()
  await mkdir(join(root, "record"))
  await writeFile(join(root, "record/status"), "todo\n")
  await commitAll(root, "test: add a record")
  const clean = await contentIdentity(root, "record")
  await writeFile(join(root, "record/status"), "done\n")
  await commitAll(root, "test: move the record")
  expect(await contentIdentity(root, "record")).toBe(clean)
  await writeFile(join(root, "input"), "edited\n")
  const dirty = await contentIdentity(root, "record")
  expect(dirty).not.toBe(clean)
  await commitAll(root, "test: commit the edit")
  expect(await contentIdentity(root, "record")).toBe(dirty)
  await writeFile(join(root, "untracked"), "new\n")
  expect(await contentIdentity(root, "record")).not.toBe(dirty)
  expect(await gitOk(root, ["status", "--porcelain"])).toContain("?? untracked")
})

test("clean content identity matches after dirtied then committed without an excluded change", async () => {
  const root = await repository()
  await mkdir(join(root, "record"))
  await writeFile(join(root, "record/status"), "todo\n")
  await commitAll(root, "test: base")
  await writeFile(join(root, "input"), "v2\n")
  const dirty = await contentIdentity(root, "record")
  await commitAll(root, "test: commit v2")
  expect(await contentIdentity(root, "record")).toBe(dirty)
})

test("a staged rename retains the exact working bytes of a destination with whitespace", async () => {
  const root = await repository()
  const destination = " spaced \nname.txt"
  await writeFile(join(root, ".gitattributes"), "*.txt text eol=lf\n")
  await gitOk(root, ["mv", "input", destination])
  await writeFile(join(root, destination), "updated\n")
  const before = await checkoutSnapshot(root)
  await writeFile(join(root, destination), "updated\r\n")
  expect(await checkoutSnapshot(root)).not.toBe(before)
})

test("a clean filter cannot hide a same-size change from a checkout snapshot", async () => {
  const root = await repository()
  await gitOk(root, ["config", "filter.lower.clean", "tr A-Z a-z"])
  await writeFile(join(root, ".gitattributes"), "input filter=lower\n")
  await commitAll(root, "test: normalize case")
  const before = await checkoutState(root)
  await writeFile(join(root, "input"), "ORIGINAL\n")
  await gitOk(root, ["add", "input"])
  const after = await checkoutState(root)
  expect(after.clean).toBe(true)
  expect(sameCheckout(before, after)).toBe(false)
  expect(await readFile(join(root, "input"), "utf8")).toBe("ORIGINAL\n")
})

test("a directory replacing a tracked file contributes no ignored build output", async () => {
  const root = await repository()
  await rm(join(root, "input"))
  const ignored = join(root, "input", "out")
  await mkdir(ignored, { recursive: true })
  const before = await checkoutSnapshot(root)
  await writeFile(join(ignored, "build"), "ignored\n")
  expect(await checkoutSnapshot(root)).toBe(before)
})

test("deletions and replacement symlinks never follow a deleted tracked file's parent", async () => {
  const root = await repository()
  const nested = join(root, "nested")
  await mkdir(nested)
  await writeFile(join(nested, "child"), "tracked\n")
  await commitAll(root, "test: track nested file")
  const before = await checkoutSnapshot(root)
  await rm(nested, { recursive: true })
  const deleted = await checkoutSnapshot(root)
  expect(deleted).not.toBe(before)
  await mkdir(join(root, "out"))
  await symlink("out", nested)
  const linked = await checkoutSnapshot(root)
  expect(linked).not.toBe(deleted)
  await writeFile(join(root, "out", "child"), "ignored\n")
  expect(await checkoutSnapshot(root)).toBe(linked)
  await gitOk(root, ["add", "-A"])
  const staged = await checkoutSnapshot(root)
  expect(staged).not.toBe(linked)
  await rm(nested)
  await symlink("input", nested)
  expect(await checkoutSnapshot(root)).not.toBe(staged)
})

test("a conflicted file contributes its current working bytes", async () => {
  const root = await repository()
  const path = join(root, "input")
  await gitOk(root, ["checkout", "-b", "side"])
  await writeFile(path, "side\n")
  await commitAll(root, "test: side edit")
  await gitOk(root, ["checkout", "main"])
  await writeFile(path, "main\n")
  await commitAll(root, "test: main edit")
  expect((await git(root, ["merge", "side"])).code).toBe(1)
  const conflict = await checkoutSnapshot(root)
  await writeFile(path, "resolved\n")
  expect(await checkoutSnapshot(root)).not.toBe(conflict)
})

test("a malformed tracked status record aborts fingerprinting without altering the summary", () => {
  const records = Object.freeze(["1 .M N..."])
  expect(() => trackedWorktreePaths(records)).toThrow(
    "unrecognized Git status record while fingerprinting the checkout",
  )
  expect(records).toEqual(["1 .M N..."])
})

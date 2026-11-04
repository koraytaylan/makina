import { expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { lstat, mkdir, readdir, readFile, rename, rm, symlink, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import {
  checkoutState,
  frameUntrackedEntries,
  restoreCheckout,
  sameCheckout,
} from "../src/checkoutSnapshot.ts"
import { gitOk } from "../src/git.ts"
import { revParse } from "../src/gitRepository.ts"
import { commitAll } from "../src/gitTree.ts"
import {
  realOrListedPath,
  sharedControlDigest,
  sharedGitState,
  sharedGitStateChanges,
} from "../src/sharedGitState.ts"
import {
  frameRecord,
  hashRegularFile,
  RegularFileMismatchError,
  snapshotEntry,
} from "../src/snapshotEntries.ts"
import { initTestRepository, scratchDirectories } from "./execution.ts"
import { required } from "./required.ts"

const scratchDirectory = scratchDirectories("makina-checkout-state-")

async function repository(): Promise<string> {
  const root = await scratchDirectory()
  await initTestRepository(root)
  await writeFile(join(root, ".gitignore"), "out/\n")
  await writeFile(join(root, "input"), "original\n")
  await commitAll(root, "test: seed the checkout", { withoutHooks: true })
  return root
}

/** Commit an edit, leave an untracked file and ignored output behind. */
async function mutate(root: string): Promise<void> {
  await writeFile(join(root, "input"), "changed\n")
  await commitAll(root, "test: mutate the checkout", { withoutHooks: true })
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
  // A parent replaced by a file vanished the entry just as a deleted one did.
  expect(await snapshotEntry(root, "input/child")).toEqual({ path: "input/child", kind: "missing" })
})

/** Control paths mirrored from the implementation for an independent digest. */
const CONTROL_PATHS = [
  "config",
  "hooks",
  "info",
  "objects/info/alternates",
  "objects/info/http-alternates",
  "shallow",
]

/** Generated maintenance output mirrored from the implementation. */
const GENERATED_INFO_REFS = join("info", "refs")

/** Reference digest that snapshots every path, top-level ones included, afresh. */
async function referenceControlDigest(commonDir: string): Promise<string> {
  // A control directory holding only generated output digests as missing.
  const emptied = new Set<string>()
  const nested = await Promise.all(
    CONTROL_PATHS.map(async (path) => {
      if ((await snapshotEntry(commonDir, path)).kind !== "directory") {
        return [path]
      }
      const children = (await readdir(join(commonDir, path), { recursive: true }))
        .map((child) => join(path, child))
        .filter((child) => child !== GENERATED_INFO_REFS)
      if (children.length === 0) {
        emptied.add(path)
      }
      return [path, ...children]
    }),
  )
  const paths = nested.flat().sort((left, right) => {
    if (left < right) {
      return -1
    }
    return Number(left > right)
  })
  const entries = await Promise.all(
    paths.map((path) => {
      if (emptied.has(path)) {
        return { path, kind: "missing" }
      }
      return snapshotEntry(commonDir, path)
    }),
  )
  const hash = createHash("sha256")
  frameRecord(hash, String(paths.length))
  for (const entry of entries) {
    frameRecord(hash, JSON.stringify(entry))
  }
  return hash.digest("hex")
}

/** Write `content` at `path` under `root`, creating missing parent directories. */
async function writeNested(root: string, path: string, content: string): Promise<void> {
  await mkdir(dirname(join(root, path)), { recursive: true })
  await writeFile(join(root, path), content)
}

test("the shared control digest stays byte-identical and tracks top-level and nested edits", async () => {
  const root = await repository()
  const commonDir = join(root, ".git")
  await writeNested(commonDir, "shallow", "")
  await writeNested(commonDir, "info/exclude", "# local\n")
  const first = (await sharedGitState(root)).control
  expect(first).toBe(await referenceControlDigest(commonDir))
  await writeNested(commonDir, "hooks/pre-commit", "#!/bin/sh\n")
  const nested = (await sharedGitState(root)).control
  expect(nested).not.toBe(first)
  expect(nested).toBe(await referenceControlDigest(commonDir))
  await writeNested(commonDir, "objects/info/alternates", "/elsewhere\n")
  const alternates = (await sharedGitState(root)).control
  expect(alternates).not.toBe(nested)
  expect(alternates).toBe(await referenceControlDigest(commonDir))
  await rm(join(commonDir, "shallow"))
  const removed = (await sharedGitState(root)).control
  expect(removed).not.toBe(alternates)
  expect(removed).toBe(await referenceControlDigest(commonDir))
})

test("routine repack output leaves the control digest unchanged while info edits still count", async () => {
  const root = await repository()
  const commonDir = join(root, ".git")
  // Without a template info directory, repacking creates one holding only generated output.
  await rm(join(commonDir, "info"), { recursive: true, force: true })
  const bare = await sharedControlDigest(root)
  // Repacking runs update-server-info, which (re)writes info/refs and objects/info/packs.
  await gitOk(root, ["repack", "-d", "-l"])
  expect(await Bun.file(join(commonDir, "info/refs")).exists()).toBe(true)
  expect(await Bun.file(join(commonDir, "objects/info/packs")).exists()).toBe(true)
  expect(await sharedControlDigest(root)).toBe(bare)
  expect(await sharedControlDigest(root)).toBe(await referenceControlDigest(commonDir))
  await writeNested(commonDir, "info/exclude", "# local\n")
  const excluded = await sharedControlDigest(root)
  expect(excluded).not.toBe(bare)
  await writeFile(join(root, "input"), "repacked\n")
  await commitAll(root, "test: add objects to repack", { withoutHooks: true })
  await gitOk(root, ["repack", "-d", "-l"])
  expect(await sharedControlDigest(root)).toBe(excluded)
  expect(await sharedControlDigest(root)).toBe(await referenceControlDigest(commonDir))
  await writeNested(commonDir, "info/exclude", "# changed\n")
  expect(await sharedControlDigest(root)).not.toBe(excluded)
})

test("shared Git state records detached and stale worktrees and reports their changes", async () => {
  const root = await repository()
  const real = await realOrListedPath(root)
  const parent = await scratchDirectory()
  const [user, detached, stale] = await Promise.all(
    ["user", "detached", "stale"].map(async (name) => join(await realOrListedPath(parent), name)),
  )
  await gitOk(root, ["worktree", "add", "-q", "-b", "userbr", required(user, "user")])
  await gitOk(root, ["worktree", "add", "-q", "--detach", required(stale, "stale")])
  await rm(required(stale, "stale"), { recursive: true, force: true })
  const before = await sharedGitState(root)
  expect(before.worktrees.get(real)).toEqual({ branch: "refs/heads/main", stale: false })
  expect(before.worktrees.get(required(user, "user"))).toEqual({
    branch: "refs/heads/userbr",
    stale: false,
  })
  expect(before.worktrees.get(required(stale, "stale"))).toEqual({ stale: true })
  await gitOk(root, ["worktree", "add", "-q", "--detach", required(detached, "detached")])
  await gitOk(root, ["worktree", "remove", "--force", required(user, "user")])
  // Pruning the registration that was already stale at the first read is routine host cleanup.
  await gitOk(root, ["worktree", "prune"])
  const after = await sharedGitState(root)
  expect(after.worktrees.get(required(detached, "detached"))).toEqual({ stale: false })
  const scratch = join(parent, "build")
  expect(sharedGitStateChanges(before, after, real, scratch)).toEqual([
    `worktree ${detached}`,
    `removed worktree ${user}`,
  ])
})

test("sharedControlDigest equals sharedGitState's control from every linked worktree", async () => {
  const root = await repository()
  await writeNested(join(root, ".git"), "hooks/pre-commit", "#!/bin/sh\n")
  const linked = join(await scratchDirectory(), "linked")
  await gitOk(root, ["worktree", "add", "-q", "-b", "linked", linked])
  const { control } = await sharedGitState(root)
  expect(await sharedControlDigest(root)).toBe(control)
  expect(await sharedControlDigest(linked)).toBe(control)
  expect((await sharedGitState(linked)).control).toBe(control)
  await writeNested(join(root, ".git"), "info/exclude", "# changed\n")
  expect(await sharedControlDigest(linked)).not.toBe(control)
  expect(await sharedControlDigest(linked)).toBe((await sharedGitState(root)).control)
})

test("realOrListedPath resolves links, keeps absent paths literal and rethrows other failures", async () => {
  const root = await scratchDirectory()
  const real = await realOrListedPath(root)
  await writeFile(join(root, "file"), "content\n")
  await symlink(join(root, "file"), join(root, "link"))
  await symlink(join(root, "loop"), join(root, "loop"))
  expect(await realOrListedPath(join(root, "link"))).toBe(join(real, "file"))
  const missing = join(root, "missing")
  expect(await realOrListedPath(missing)).toBe(missing)
  const underFile = join(root, "file", "child")
  expect(await realOrListedPath(underFile)).toBe(underFile)
  await expect(realOrListedPath(join(root, "loop"))).rejects.toMatchObject({ code: "ELOOP" })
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

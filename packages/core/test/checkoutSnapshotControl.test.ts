import { expect, spyOn, test } from "bun:test"
import { createHash } from "node:crypto"
import { mkdir, readdir, readFile, rename, rm, symlink, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { checkoutSnapshot, checkoutState } from "../src/checkoutSnapshot.ts"
import { gitOk } from "../src/git.ts"
import { commitAll } from "../src/gitTree.ts"
import {
  realOrListedPath,
  sharedControlDigest,
  sharedGitState,
  sharedGitStateChanges,
} from "../src/sharedGitState.ts"
import {
  frameMeasuredEntries,
  frameRecord,
  hashRegularFile,
  snapshotEntry,
} from "../src/snapshotEntries.ts"
import { READ_CHUNK_BYTES } from "../src/snapshotMeasurements.ts"
import { registerCheckoutFixtures } from "./checkoutSnapshotFixtures.ts"
import { required } from "./required.ts"

const { repository, scratchDirectory } = registerCheckoutFixtures()

test("a file growing past one chunk after stat is hashed in full from the open handle", async () => {
  const path = join(await repository(), "input")
  const files = await import("../src/fsBoundedRead.ts")
  const read = files.readSizedBytes
  const moved = `${path}.moved`
  const grow = spyOn(files, "readSizedBytes").mockImplementationOnce(async (handle, size, max) => {
    await writeFile(path, Buffer.alloc(max + 1, "a\0b"))
    await rename(path, moved)
    await writeFile(path, "replacement")
    return read(handle, size, max)
  })
  try {
    const result = await hashRegularFile(path)
    const content = await readFile(moved)
    expect(result.bytes).toBe(content.length)
    expect(result.digest).toEqual(createHash("sha256").update(content).digest())
    expect(await readFile(path, "utf8")).toBe("replacement")
  } finally {
    grow.mockRestore()
  }
})

test("a large file hash continues after short reads until its descriptor reaches EOF", async () => {
  const path = join(await repository(), "input")
  const bytes = Buffer.alloc(READ_CHUNK_BYTES + 1, "data\0")
  await writeFile(path, bytes)
  const files = await import("../src/fsBoundedRead.ts")
  const read = files.READ_DESCRIPTOR
  const short = spyOn(files, "READ_DESCRIPTOR").mockImplementationOnce(
    (...[fd, buffer, offset, , position]) => read(fd, buffer, offset, 1, position),
  )
  try {
    const result = await hashRegularFile(path)
    expect(result.bytes).toBe(bytes.length)
    expect(result.digest).toEqual(createHash("sha256").update(bytes).digest())
    expect(short.mock.calls.at(-1)?.at(-1)).toBe(bytes.length)
  } finally {
    short.mockRestore()
  }
})

test("snapshot framing preserves UTF-8 byte lengths and waits for each nested tree", async () => {
  const hash = createHash("sha256")
  const expected = createHash("sha256")
  const entries = ["a", "ç", "d", "e"].map((path) => ({ path, kind: "directory" as const }))
  for (const entry of entries) {
    const bytes = Buffer.from(JSON.stringify(entry))
    expected.update(`${bytes.length}:`).update(bytes)
    if (entry.path !== "a") {
      expected.update("2:").update(Buffer.from("00ff", "hex"))
    }
  }
  await frameMeasuredEntries(hash, entries, (path) => {
    if (path !== "a") {
      return Promise.resolve().then(() => frameRecord(hash, Buffer.from("00ff", "hex")))
    }
  })
  expect(hash.digest("hex")).toBe(expected.digest("hex"))
})

test("a snapshot ignores upstream movement but still identifies the checked-out branch", async () => {
  const root = await repository()
  await gitOk(root, ["branch", "base"])
  await gitOk(root, ["branch", "--set-upstream-to=base"])
  await gitOk(root, ["commit", "--allow-empty", "-m", "test: move ahead of base"])
  const before = await checkoutState(root)
  await gitOk(root, ["branch", "-f", "base", "HEAD"])
  expect(await checkoutState(root)).toEqual(before)
  await gitOk(root, ["branch", "-d", "base"])
  expect(await checkoutState(root)).toEqual(before)
  await gitOk(root, ["checkout", "-b", "other"])
  expect(await checkoutSnapshot(root)).not.toBe(before.snapshot)
})

/** Control paths mirrored from the implementation for an independent digest. */
const CONTROL_PATHS = [
  "commondir",
  "config",
  "config.worktree",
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
  await commitAll(root, "test: add objects to repack")
  await gitOk(root, ["repack", "-d", "-l"])
  expect(await sharedControlDigest(root)).toBe(excluded)
  expect(await sharedControlDigest(root)).toBe(await referenceControlDigest(commonDir))
  await writeNested(commonDir, "info/exclude", "# changed\n")
  expect(await sharedControlDigest(root)).not.toBe(excluded)
})

test("a config.worktree or a commondir written into the shared Git directory changes the control digest", async () => {
  const root = await repository()
  const commonDir = join(root, ".git")
  const linked = join(await scratchDirectory(), "linked")
  await gitOk(root, ["worktree", "add", "-q", "-b", "linked", linked])
  const bare = await sharedControlDigest(linked)
  await writeNested(commonDir, "config.worktree", "[core]\n\tfsmonitor = /usr/bin/true\n")
  const configured = await sharedControlDigest(linked)
  expect(configured).not.toBe(bare)
  expect(configured).toBe(await sharedControlDigest(root))
  expect(configured).toBe(await referenceControlDigest(commonDir))
  await rm(join(commonDir, "config.worktree"))
  expect(await sharedControlDigest(linked)).toBe(bare)
  // A commondir naming the directory itself leaves Git reading the same repository.
  await writeNested(commonDir, "commondir", ".\n")
  const redirected = await sharedControlDigest(linked)
  expect(redirected).not.toBe(bare)
  expect(redirected).toBe(await referenceControlDigest(commonDir))
  // In the main working tree itself no Git is started under that file, so no digest is read there.
  await expect(sharedControlDigest(root)).rejects.toThrow("names another directory")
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

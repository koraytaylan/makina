import { expect, spyOn, test } from "bun:test"
import { createHash } from "node:crypto"
import { mkdir, readFile, rm, symlink, utimes, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { checkoutSnapshot } from "../src/checkoutSnapshot.ts"
import { compareCodeUnits } from "../src/compare.ts"
import { gitOk } from "../src/git.ts"
import { commitAll } from "../src/gitTree.ts"
import {
  checkoutEntryReader,
  frameEntries,
  frameRecord,
  hashRegularFile,
  SNAPSHOT_FRAME_WINDOW,
  SNAPSHOT_HASH_CONCURRENCY,
  snapshotEntry,
} from "../src/snapshotEntries.ts"
import { READ_CHUNK_BYTES } from "../src/snapshotMeasurements.ts"
import { registerCheckoutFixtures } from "./checkoutSnapshotFixtures.ts"

const { repository } = registerCheckoutFixtures()

test("a small checkout file needs no extra async read and an equal-size edit still changes its digest", async () => {
  const path = join(await repository(), "input")
  const reads = spyOn(await import("../src/fsBoundedRead.ts"), "READ_DESCRIPTOR")
  try {
    const time = new Date("2020-01-01T00:00:00Z")
    await utimes(path, time, time)
    const original = await hashRegularFile(path)
    await writeFile(path, "modified\n")
    await utimes(path, time, time)
    const changed = await hashRegularFile(path)
    expect(changed.bytes).toBe(original.bytes)
    expect(changed.digest).not.toEqual(original.digest)
    expect(reads).not.toHaveBeenCalled()
    await writeFile(path, Buffer.alloc(READ_CHUNK_BYTES - 1))
    expect((await hashRegularFile(path)).bytes).toBe(READ_CHUNK_BYTES - 1)
    expect(reads).toHaveBeenCalled()
  } finally {
    reads.mockRestore()
  }
})

test("concurrent scans reuse bounded buffers without leaking bytes between paths or scans", async () => {
  const root = await repository()
  const count = SNAPSHOT_HASH_CONCURRENCY * 2
  const files = Array.from({ length: count }, (_, i) => String(i))
  const body = (path: string) => Buffer.alloc(READ_CHUNK_BYTES - 1, Number(path))
  await Promise.all(files.map((path) => writeFile(join(root, path), body(path))))
  const read = spyOn(await import("../src/fsBoundedRead.ts"), "readSizedBytes")
  try {
    const scan = async () => {
      const seen: string[] = []
      await frameEntries(createHash("sha256"), root, files, {
        needsLstat: new Set(),
        visit(path, entry) {
          expect(entry.digest).toBe(createHash("sha256").update(body(path)).digest("hex"))
          seen.push(path)
        },
      })
      expect(seen).toHaveLength(files.length)
    }
    await Promise.all([scan(), scan()])
    expect(read).toHaveBeenCalledTimes(2 * files.length)
    const buffers = new Set(read.mock.calls.map((call) => call[3]))
    expect(buffers.has(undefined)).toBe(false)
    expect(buffers.size).toBeLessThanOrEqual(2 * SNAPSHOT_HASH_CONCURRENCY)
    const inspect = checkoutEntryReader(root, new Set())
    const { signal } = new AbortController()
    await inspect("0", 0, signal)
    expect(await inspect("input", 1, signal)).toEqual(await snapshotEntry(root, "input"))
  } finally {
    read.mockRestore()
  }
})

test("checkout scans read regular files from their descriptors and check each parent once per scan", async () => {
  const root = await repository()
  const parent = join(root, "src")
  await mkdir(parent)
  await writeFile(join(root, ".gitattributes"), "src/* text eol=lf\n")
  await writeFile(join(parent, "first"), "a")
  await writeFile(join(parent, "second"), "b\n")
  await commitAll(root, "test: track siblings")
  const stats = spyOn(await import("../src/fsPath.ts"), "lstatIfPresent")
  try {
    const before = await checkoutSnapshot(root)
    await writeFile(join(parent, "second"), "b\r\n")
    await gitOk(root, ["add", "src/second"])
    expect(await checkoutSnapshot(root)).not.toBe(before)
    expect(stats.mock.calls.filter(([path]) => path.startsWith(parent))).toEqual([
      [parent],
      [parent],
    ])
  } finally {
    stats.mockRestore()
  }
})

test("a file replaced after Git's comparison records its actual kind and never follows a link", async () => {
  const root = await repository()
  const path = join(root, "input")
  const read = checkoutEntryReader(root, new Set())
  const inspect = () => read("input", 0, new AbortController().signal)
  await rm(path)
  expect(await inspect()).toEqual({ path: "input", kind: "missing" })
  await symlink("absent", path)
  expect(await inspect()).toEqual(await snapshotEntry(root, "input"))
  await rm(path)
  await mkdir(path)
  expect(await inspect()).toEqual(await snapshotEntry(root, "input"))
})

test("a failed no-follow open is never accepted as a missing file when the link has changed again", async () => {
  const root = await repository()
  const path = join(root, "link")
  await symlink("input", path)
  const read = checkoutEntryReader(root, new Set())
  const stats = spyOn(await import("../src/fsPath.ts"), "lstatIfPresent").mockResolvedValueOnce(
    undefined,
  )
  try {
    await expect(read("link", 0, new AbortController().signal)).rejects.toMatchObject({
      code: "ELOOP",
    })
    expect(await readFile(path, "utf8")).toBe("original\n")
  } finally {
    stats.mockRestore()
  }
})

test("snapshot windows visit and frame every sorted entry without retaining later measurements", async () => {
  const root = await repository()
  const paths = Array.from({ length: SNAPSHOT_FRAME_WINDOW + 1 }, (_, index) => `missing-${index}`)
  const sorted = [...paths].sort(compareCodeUnits)
  const stats = spyOn(await import("../src/fsPath.ts"), "lstatIfPresent")
  const visited: string[] = []
  let readsAtFirstVisit: number | undefined
  const hash = createHash("sha256")
  try {
    await frameEntries(hash, root, paths.reverse(), {
      visit: (path, entry) => {
        readsAtFirstVisit ??= stats.mock.calls.length
        expect(entry.kind).toBe("missing")
        visited.push(path)
      },
    })
    expect(stats.mock.calls).toHaveLength(paths.length)
    expect(readsAtFirstVisit).toBe(SNAPSHOT_FRAME_WINDOW)
    expect(visited).toEqual(sorted)
    const expected = createHash("sha256")
    frameRecord(expected, String(paths.length))
    for (const path of sorted) {
      frameRecord(expected, JSON.stringify({ path, kind: "missing" }))
    }
    expect(hash.digest("hex")).toBe(expected.digest("hex"))
  } finally {
    stats.mockRestore()
  }
})

test("a visitor refusal stops a snapshot before it reads the next window", async () => {
  const root = await repository()
  const paths = Array.from({ length: SNAPSHOT_FRAME_WINDOW + 1 }, (_, index) => `missing-${index}`)
  const stats = spyOn(await import("../src/fsPath.ts"), "lstatIfPresent")
  try {
    await expect(
      frameEntries(createHash("sha256"), root, paths, {
        visit: () => {
          throw new Error("refused entry")
        },
      }),
    ).rejects.toThrow("refused entry")
    expect(stats.mock.calls).toHaveLength(SNAPSHOT_FRAME_WINDOW)
  } finally {
    stats.mockRestore()
  }
})

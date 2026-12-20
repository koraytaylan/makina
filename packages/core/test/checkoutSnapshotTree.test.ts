import { expect, spyOn, test } from "bun:test"
import { createHash } from "node:crypto"
import type { Dirent } from "node:fs"
import { mkdir } from "node:fs/promises"
import { join, relative, sep } from "node:path"
import { compareCodeUnits } from "../src/compare.ts"
import {
  frameRecord,
  frameTree,
  snapshotEntry,
  TREE_SCAN_CONCURRENCY,
} from "../src/snapshotEntries.ts"
import { scratchDirectories } from "./execution.ts"
import { within } from "./timing.ts"

const scratchDirectory = scratchDirectories("makina-snapshot-tree-")

/** A two-level directory tree whose listings can settle together regardless of filesystem speed. */
async function treeFixture() {
  const root = await scratchDirectory()
  const names = Array.from({ length: TREE_SCAN_CONCURRENCY }, (_, index) => `dir-${index}`)
  const paths = names.flatMap((parent) => [parent, ...names.map((name) => join(parent, name))])
  await Promise.all(paths.map((path) => mkdir(join(root, path), { recursive: true })))
  const files: { readdir: (path: string, options: { withFileTypes: true }) => Promise<Dirent[]> } =
    await import("node:fs/promises")
  const entries = await files.readdir(root, { withFileTypes: true })
  const read = async (path: string): Promise<Dirent[]> => {
    await new Promise<void>((resolve) => setImmediate(resolve))
    if (relative(root, path).includes(sep)) {
      return []
    }
    return entries
  }
  return { root, paths, files, read }
}

test("a nested snapshot tree shares one directory read bound and frames every path in sorted order", async () => {
  const { root, paths, files, read } = await treeFixture()
  let active = 0
  let peak = 0
  const listings = spyOn(files, "readdir").mockImplementation(async (path) => {
    active += 1
    peak = Math.max(peak, active)
    const entries = await read(path)
    active -= 1
    return entries
  })
  try {
    const hash = createHash("sha256")
    await within(frameTree(hash, root), "tree snapshot")
    expect(peak).toBe(TREE_SCAN_CONCURRENCY)
    expect(active).toBe(0)
    expect(listings.mock.calls).toHaveLength(paths.length + 1)
    const expected = createHash("sha256")
    frameRecord(expected, String(paths.length))
    for (const entry of await Promise.all(
      paths.sort(compareCodeUnits).map((path) => snapshotEntry(root, path)),
    )) {
      frameRecord(expected, JSON.stringify(entry))
    }
    expect(hash.digest("hex")).toBe(expected.digest("hex"))
  } finally {
    listings.mockRestore()
  }
})

test.each(["failure", "stop"] as const)(
  "a directory read %s drains siblings without scanning their descendants or framing partial data",
  async (cause) => {
    const { root, files, read } = await treeFixture()
    const stop = new AbortController()
    const reason = Object.assign(new Error("nested directory read interrupted"), { code: "EACCES" })
    let active = 0
    let interrupted = false
    const listings = spyOn(files, "readdir").mockImplementation(async (path) => {
      active += 1
      try {
        const entries = await read(path)
        if (path !== root && !interrupted) {
          interrupted = true
          if (cause === "failure") {
            throw reason
          }
          stop.abort(reason)
        }
        return entries
      } finally {
        active -= 1
      }
    })
    try {
      const hash = createHash("sha256")
      await expect(
        within(frameTree(hash, root, stop.signal), "interrupted tree snapshot"),
      ).rejects.toBe(reason)
      expect(active).toBe(0)
      expect(listings.mock.calls).toHaveLength(TREE_SCAN_CONCURRENCY + 1)
      expect(hash.digest("hex")).toBe(createHash("sha256").digest("hex"))
    } finally {
      listings.mockRestore()
    }
  },
)

test("a pre-aborted tree snapshot does not start a directory read", async () => {
  const root = await scratchDirectory()
  const listings = spyOn(await import("node:fs/promises"), "readdir")
  try {
    const reason = new Error("stopped before scan")
    await expect(frameTree(createHash("sha256"), root, AbortSignal.abort(reason))).rejects.toBe(
      reason,
    )
    expect(listings).not.toHaveBeenCalled()
  } finally {
    listings.mockRestore()
  }
})

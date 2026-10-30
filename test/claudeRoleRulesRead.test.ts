import { expect, test } from "bun:test"
import type { FileHandle } from "node:fs/promises"
import { readToLimit } from "../src/claude/roleHook.ts"

/** Bytes a short-read handle returns per read in these tests. */
const SHORT_CHUNK_BYTES = 3

/** A rules read bound smaller than the file, and the bound that reaches its whole length. */
const SMALL_BOUND_BYTES = 5
const LARGE_BOUND_BYTES = 64

/** A handle that returns at most `chunk` bytes per read, like a short POSIX read of a regular file. */
function shortReads(content: Buffer, chunk: number): Pick<FileHandle, "read"> {
  return {
    read: (buffer, offset, length, position) => {
      const start = Number(position)
      const count = Math.min(length, chunk, Math.max(0, content.length - start))
      content.copy(buffer, offset, start, start + count)
      return Promise.resolve({ bytesRead: count, buffer })
    },
  } as Pick<FileHandle, "read">
}

test("a rules read that returns short chunks still collects the whole file", async () => {
  const content = Buffer.from("rules-file-content-read-in-short-chunks")
  const buffer = Buffer.alloc(content.length + 1)
  const read = await readToLimit(shortReads(content, SHORT_CHUNK_BYTES), buffer)
  expect(read).toBe(content.length)
  expect(buffer.subarray(0, read).equals(content)).toBe(true)
})

test("a rules read stops at the buffer's bound and at the end of the file", async () => {
  const content = Buffer.from("abcdefgh")
  expect(await readToLimit(shortReads(content, 2), Buffer.alloc(SMALL_BOUND_BYTES))).toBe(
    SMALL_BOUND_BYTES,
  )
  expect(await readToLimit(shortReads(content, 2), Buffer.alloc(LARGE_BOUND_BYTES))).toBe(
    content.length,
  )
})

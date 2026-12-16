import { expect, test } from "bun:test"
import type { FileHandle } from "node:fs/promises"
import { readSizedBytes, readToLimit } from "../src/fsBoundedRead.ts"

/** Bytes a short-read handle returns per read in these tests. */
const SHORT_CHUNK_BYTES = 3

/** A rules read bound smaller than the file, and the bound that reaches its whole length. */
const SMALL_BOUND_BYTES = 5
const LARGE_BOUND_BYTES = 64

/** A handle that returns at most `chunk` bytes per read, like a short POSIX read of a regular file. */
function shortReads(content: Buffer, chunk: number): Pick<FileHandle, "read"> {
  const read = (
    target: Buffer,
    offset: number,
    length: number,
    position: number,
  ): Promise<{ bytesRead: number; buffer: Buffer }> => {
    const count = Math.min(length, chunk, Math.max(0, content.length - position))
    content.copy(target, offset, position, position + count)
    return Promise.resolve({ bytesRead: count, buffer: target })
  }
  return { read } as unknown as Pick<FileHandle, "read">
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

test("a file growing after stat keeps its prefix and the byte proving overflow", async () => {
  const content = Buffer.from("abcdefgh")
  const handle = shortReads(content, SHORT_CHUNK_BYTES)
  expect(await readSizedBytes(handle, 0, LARGE_BOUND_BYTES)).toEqual(content)
  expect(await readSizedBytes(handle, 2, SMALL_BOUND_BYTES)).toEqual(
    content.subarray(0, SMALL_BOUND_BYTES + 1),
  )
})

test("a first read of exactly the reported size still probes for growth up to one byte past the bound", async () => {
  const content = Buffer.from("abcdefgh")
  const read = shortReads(content, SHORT_CHUNK_BYTES)
  expect(await readSizedBytes(read, SHORT_CHUNK_BYTES, LARGE_BOUND_BYTES)).toEqual(content)
  expect(await readSizedBytes(read, SHORT_CHUNK_BYTES, SHORT_CHUNK_BYTES)).toEqual(
    content.subarray(0, SHORT_CHUNK_BYTES + 1),
  )
  expect(await readSizedBytes(read, LARGE_BOUND_BYTES, LARGE_BOUND_BYTES)).toEqual(content)
})

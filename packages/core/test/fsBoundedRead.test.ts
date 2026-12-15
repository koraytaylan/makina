import { expect, test } from "bun:test"
import { symlink, writeFile } from "node:fs/promises"
import { join } from "node:path"
import {
  DIRECTORY_CODE,
  NOT_REGULAR_FILE_CODE,
  OVER_BOUND_CODE,
  readBoundedStateBytes,
  readBoundedStateFile,
  readStateFileTail,
} from "../src/fsBoundedRead.ts"
import { scratchDirectories, sh } from "./execution.ts"
import { within } from "./timing.ts"

const scratch = scratchDirectories("fs-bounded-read-")

/** A tail shorter than the record, and one longer. */
const SHORT_TAIL_BYTES = 4
const LONG_TAIL_BYTES = 64

test("a tail read gives the end of a longer file and the whole of a shorter one", async () => {
  const path = join(await scratch(), "record")
  await writeFile(path, "0123456789")
  expect(await readStateFileTail(path, SHORT_TAIL_BYTES)).toBe("6789")
  expect(await readStateFileTail(path, LONG_TAIL_BYTES)).toBe("0123456789")
})

test("a missing file reads as undefined, and a directory or a link is refused", async () => {
  const directory = await scratch()
  expect(await readStateFileTail(join(directory, "absent"), SHORT_TAIL_BYTES)).toBeUndefined()
  await expect(readStateFileTail(directory, SHORT_TAIL_BYTES)).rejects.toThrow(
    "is not a regular file",
  )
  const target = join(directory, "target")
  await writeFile(target, "text")
  const link = join(directory, "link")
  await symlink(target, link)
  await expect(readStateFileTail(link, SHORT_TAIL_BYTES)).rejects.toThrow()
})

test.each([
  ["a whole read", readBoundedStateFile],
  ["a tail read", readStateFileTail],
])(
  "%s refuses a directory and a FIFO by code, without waiting for the FIFO's writer",
  async (_, read) => {
    const directory = await scratch()
    await expect(read(directory, LONG_TAIL_BYTES)).rejects.toMatchObject({
      code: DIRECTORY_CODE,
      message: `refused: ${directory} is not a regular file`,
    })
    expect((await sh(directory, "mkfifo fifo")).code).toBe(0)
    const fifo = join(directory, "fifo")
    await expect(within(read(fifo, LONG_TAIL_BYTES), "the read of a FIFO")).rejects.toMatchObject({
      code: NOT_REGULAR_FILE_CODE,
      message: `refused: ${fifo} is not a regular file`,
    })
  },
)

test("a whole read refuses a file over its bound by code", async () => {
  const path = join(await scratch(), "record")
  await writeFile(path, "0123456789")
  await expect(readBoundedStateFile(path, SHORT_TAIL_BYTES)).rejects.toMatchObject({
    code: OVER_BOUND_CODE,
    message: `refused: ${path} exceeds ${SHORT_TAIL_BYTES} bytes`,
  })
})

test("a small record retains only its size and the extra byte used to detect growth", async () => {
  const path = join(await scratch(), "tiny")
  await writeFile(path, "abc")
  const bytes = await readBoundedStateBytes(path, LONG_TAIL_BYTES)
  expect(bytes?.buffer.byteLength).toBe("abc".length + 1)
})

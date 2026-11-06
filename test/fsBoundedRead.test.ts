import { expect, test } from "bun:test"
import { symlink, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { readStateFileTail } from "../src/fsBoundedRead.ts"
import { scratchDirectories } from "./execution.ts"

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

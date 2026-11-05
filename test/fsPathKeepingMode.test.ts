/** The mode-keeping atomic rewrite every settings writer shares. */
import { expect, test } from "bun:test"
import { chmod, readdir, readFile, stat } from "node:fs/promises"
import { join } from "node:path"
import process from "node:process"
import { PERMISSION_MODULUS, PRIVATE_FILE_MODE, writeFileKeepingMode } from "../src/fsPath.ts"
import {
  PERMISSION_BITS,
  READ_WRITE_MODE,
  SHARED_FILE_MODE,
  scratchDirectories,
} from "./execution.ts"

const scratch = scratchDirectories("makina-fs-keep-mode-")
/** The usual umask, which strips group and world write but keeps any execute bit a creation mode asks for. */
const COMMON_UMASK = 0o022
/** The setgid bit, a special bit a rewrite must keep as exactly as the permission bits. */
const SETGID_BIT = 0o2000
/** A shared file mode with the setgid bit. */
const SETGID_SHARED_MODE = SETGID_BIT + SHARED_FILE_MODE

test("writeFileKeepingMode keeps an existing file's exact mode, special bits too, under a narrowing umask, and gives a new file the default", async () => {
  const root = await scratch()
  const target = join(root, "settings.json")
  // A new file takes the creation default the umask leaves, here the usual group- and world-readable one.
  const creationUmask = process.umask(COMMON_UMASK)
  try {
    await writeFileKeepingMode(target, "first", { durable: true })
  } finally {
    process.umask(creationUmask)
  }
  expect(await readFile(target, "utf8")).toBe("first")
  expect((await stat(target)).mode % PERMISSION_MODULUS).toBe(READ_WRITE_MODE)
  await chmod(target, SETGID_SHARED_MODE)
  const previousUmask = process.umask(PERMISSION_BITS - PRIVATE_FILE_MODE)
  try {
    await writeFileKeepingMode(target, "second", { durable: true })
  } finally {
    process.umask(previousUmask)
  }
  expect(await readFile(target, "utf8")).toBe("second")
  expect((await stat(target)).mode % PERMISSION_MODULUS).toBe(SETGID_SHARED_MODE)
  expect(await readdir(root)).toEqual(["settings.json"])
})

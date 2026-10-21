import { expect, test } from "bun:test"
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import process from "node:process"
import {
  isAbsentPathError,
  isMissingFileError,
  PRIVATE_FILE_MODE,
  pathPresent,
  unlessAbsent,
  unlessMissing,
  writeFileAtomic,
} from "../src/fsPath.ts"

/** Permission bits that deny every access to a directory's entries. */
const NO_ACCESS_MODE = 0o000
/** Permission bits that restore owner access for cleanup. */
const OWNER_ACCESS_MODE = 0o700
/** Group- and world-readable bits that a umask normally strips from a creation mode. */
const SHARED_FILE_MODE = 0o664
/** Every permission bit; a umask of this minus a mode leaves only that mode. */
const PERMISSION_BITS = 0o777
/** Dividing a stat mode by this leaves its permission bits as the remainder. */
const PERMISSION_MODULUS = 0o1000

/** A filesystem-shaped error carrying only `code`. */
function codedError(code: string): NodeJS.ErrnoException {
  return Object.assign(new Error(code), { code })
}

test("isAbsentPathError accepts only proven absence and rejects every other failure", () => {
  expect(isAbsentPathError(codedError("ENOENT"))).toBe(true)
  expect(isAbsentPathError(codedError("ENOTDIR"))).toBe(true)
  for (const code of ["EACCES", "EIO", "ELOOP", "ENAMETOOLONG", "ERR_INVALID_ARG_VALUE"])
    expect(isAbsentPathError(codedError(code))).toBe(false)
  expect(isAbsentPathError(new Error("no code"))).toBe(false)
  expect(isAbsentPathError(undefined)).toBe(false)
  expect(isAbsentPathError(null)).toBe(false)
})

test("pathPresent reports only a provably missing path as absent and rethrows other failures", async () => {
  const root = await mkdtemp(join(tmpdir(), "makina-path-present-"))
  const locked = join(root, "locked")
  try {
    await writeFile(join(root, "file"), "x")
    await mkdir(locked)
    expect(await pathPresent(join(root, "file"))).toBe(true)
    expect(await pathPresent(join(root, "missing"))).toBe(false)
    // A file in a parent position (ENOTDIR) still proves the path is absent.
    expect(await pathPresent(join(root, "file", "child"))).toBe(false)
    await chmod(locked, NO_ACCESS_MODE)
    // Root bypasses permission bits, so the unreadable case is only observable for other users.
    if (process.getuid?.() !== 0) {
      await expect(pathPresent(join(locked, "child"))).rejects.toMatchObject({ code: "EACCES" })
    }
  } finally {
    await chmod(locked, OWNER_ACCESS_MODE).catch(() => undefined)
    await rm(root, { recursive: true, force: true })
  }
})

test("writeFileAtomic replaces content, applies an exact mode and leaves no temporary file", async () => {
  const root = await mkdtemp(join(tmpdir(), "makina-atomic-write-"))
  const target = join(root, "state.json")
  const previousUmask = process.umask(PERMISSION_BITS - PRIVATE_FILE_MODE)
  try {
    await writeFileAtomic(target, "first")
    expect(await readFile(target, "utf8")).toBe("first")
    await writeFileAtomic(target, "second", { mode: SHARED_FILE_MODE })
    expect(await readFile(target, "utf8")).toBe("second")
    // The exact chmod widens past the restrictive umask that narrowed the creation mode.
    expect((await stat(target)).mode % PERMISSION_MODULUS).toBe(SHARED_FILE_MODE)
    await writeFileAtomic(target, "third", { mode: PRIVATE_FILE_MODE })
    expect((await stat(target)).mode % PERMISSION_MODULUS).toBe(PRIVATE_FILE_MODE)
    expect(await readdir(root)).toEqual(["state.json"])
  } finally {
    process.umask(previousUmask)
    await rm(root, { recursive: true, force: true })
  }
})

test("writeFileAtomic removes its temporary file and keeps the old content when the rename fails", async () => {
  const root = await mkdtemp(join(tmpdir(), "makina-atomic-failure-"))
  // A non-empty directory at the target makes the rename fail after the write succeeded.
  const target = join(root, "occupied")
  try {
    await mkdir(target)
    await writeFile(join(target, "kept"), "old")
    await expect(writeFileAtomic(target, "new")).rejects.toBeDefined()
    expect(await readdir(root)).toEqual(["occupied"])
    expect(await readFile(join(target, "kept"), "utf8")).toBe("old")
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("a durable writeFileAtomic replaces content with an exact mode and leaves no temporary file", async () => {
  const root = await mkdtemp(join(tmpdir(), "makina-durable-write-"))
  const target = join(root, "state.json")
  const previousUmask = process.umask(PERMISSION_BITS - PRIVATE_FILE_MODE)
  try {
    await writeFileAtomic(target, "first", { durable: true })
    expect(await readFile(target, "utf8")).toBe("first")
    await writeFileAtomic(target, "second", { durable: true, mode: SHARED_FILE_MODE })
    expect(await readFile(target, "utf8")).toBe("second")
    expect((await stat(target)).mode % PERMISSION_MODULUS).toBe(SHARED_FILE_MODE)
    await writeFileAtomic(target, "third", { durable: true, mode: PRIVATE_FILE_MODE })
    expect(await readFile(target, "utf8")).toBe("third")
    expect((await stat(target)).mode % PERMISSION_MODULUS).toBe(PRIVATE_FILE_MODE)
    expect(await readdir(root)).toEqual(["state.json"])
  } finally {
    process.umask(previousUmask)
    await rm(root, { recursive: true, force: true })
  }
})

test("a durable writeFileAtomic removes its temporary file and keeps the old content when the rename fails", async () => {
  const root = await mkdtemp(join(tmpdir(), "makina-durable-failure-"))
  const target = join(root, "occupied")
  try {
    await mkdir(target)
    await writeFile(join(target, "kept"), "old")
    await expect(writeFileAtomic(target, "new", { durable: true })).rejects.toBeDefined()
    expect(await readdir(root)).toEqual(["occupied"])
    expect(await readFile(join(target, "kept"), "utf8")).toBe("old")
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("a durable writeFileAtomic into a missing directory fails without creating it", async () => {
  const root = await mkdtemp(join(tmpdir(), "makina-durable-missing-"))
  try {
    await expect(
      writeFileAtomic(join(root, "missing", "state.json"), "new", { durable: true }),
    ).rejects.toMatchObject({ code: "ENOENT" })
    expect(await readdir(root)).toEqual([])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("isMissingFileError accepts ENOENT alone", () => {
  expect(isMissingFileError(codedError("ENOENT"))).toBe(true)
  for (const code of ["ENOTDIR", "EACCES", "EIO"])
    expect(isMissingFileError(codedError(code))).toBe(false)
  expect(isMissingFileError(new Error("plain"))).toBe(false)
  expect(isMissingFileError(undefined)).toBe(false)
})

test("unlessMissing falls back only for a missing file and rethrows every other failure", async () => {
  const root = await mkdtemp(join(tmpdir(), "makina-unless-missing-"))
  try {
    await writeFile(join(root, "present"), "content")
    expect(await unlessMissing(readFile(join(root, "present"), "utf8"), "")).toBe("content")
    expect(await unlessMissing(readFile(join(root, "absent"), "utf8"), "")).toBe("")
    expect(await unlessMissing(readFile(join(root, "absent"), "utf8"))).toBeUndefined()
    expect(await unlessMissing(readdir(join(root, "absent")), [])).toEqual([])
    // A file used as a parent directory is ENOTDIR: malformed, not missing.
    await expect(
      unlessMissing(readFile(join(root, "present", "child"), "utf8")),
    ).rejects.toMatchObject({
      code: "ENOTDIR",
    })
    const denied = codedError("EACCES")
    await expect(unlessMissing(Promise.reject(denied), "")).rejects.toBe(denied)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("unlessAbsent falls back for a missing file or a non-directory parent and rethrows the rest", async () => {
  const root = await mkdtemp(join(tmpdir(), "makina-unless-absent-"))
  try {
    await writeFile(join(root, "present"), "content")
    expect(await unlessAbsent(readFile(join(root, "present"), "utf8"), "")).toBe("content")
    expect(await unlessAbsent(readFile(join(root, "absent"), "utf8"))).toBeUndefined()
    // Unlike unlessMissing, a file used as a parent directory proves the path absent.
    expect(await unlessAbsent(readdir(join(root, "present", "child")), [])).toEqual([])
    const denied = codedError("EACCES")
    await expect(unlessAbsent(Promise.reject(denied), "")).rejects.toBe(denied)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

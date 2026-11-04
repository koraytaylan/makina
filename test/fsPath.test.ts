import { expect, test } from "bun:test"
import {
  chmod,
  mkdir,
  readdir,
  readFile,
  realpath,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises"
import { join } from "node:path"
import process from "node:process"
import { readBoundedStateFile } from "../src/fsBoundedRead.ts"
import {
  canonicalPath,
  canonicalPathSync,
  canonicalPaths,
  MAX_SYMLINK_HOPS,
} from "../src/fsCanonicalPath.ts"
import {
  isAbsentPathError,
  isMissingFileError,
  PRIVATE_FILE_MODE,
  pathPresent,
  unlessAbsent,
  unlessMissing,
  writeFileAtomic,
} from "../src/fsPath.ts"
import { scratchDirectories } from "./execution.ts"

const scratch = scratchDirectories("makina-fs-path-")

/** A byte bound generous enough that only the symbolic link, not its size, can fail a read. */
const LINK_READ_BOUND_BYTES = 64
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
  for (const code of ["EACCES", "EIO", "ELOOP", "ENAMETOOLONG", "ERR_INVALID_ARG_VALUE"]) {
    expect(isAbsentPathError(codedError(code))).toBe(false)
  }
  expect(isAbsentPathError(new Error("no code"))).toBe(false)
  expect(isAbsentPathError(undefined)).toBe(false)
  expect(isAbsentPathError(null)).toBe(false)
})

test("pathPresent reports only a provably missing path as absent and rethrows other failures", async () => {
  const root = await scratch()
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
  }
})

test("writeFileAtomic replaces content, applies an exact mode and leaves no temporary file", async () => {
  const root = await scratch()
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
  }
})

test("writeFileAtomic removes its temporary file and keeps the old content when the rename fails", async () => {
  const root = await scratch()
  // A non-empty directory at the target makes the rename fail after the write succeeded.
  const target = join(root, "occupied")
  await mkdir(target)
  await writeFile(join(target, "kept"), "old")
  await expect(writeFileAtomic(target, "new")).rejects.toBeDefined()
  expect(await readdir(root)).toEqual(["occupied"])
  expect(await readFile(join(target, "kept"), "utf8")).toBe("old")
})

test("a durable writeFileAtomic replaces content with an exact mode and leaves no temporary file", async () => {
  const root = await scratch()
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
  }
})

test("a durable writeFileAtomic removes its temporary file and keeps the old content when the rename fails", async () => {
  const root = await scratch()
  const target = join(root, "occupied")
  await mkdir(target)
  await writeFile(join(target, "kept"), "old")
  await expect(writeFileAtomic(target, "new", { durable: true })).rejects.toBeDefined()
  expect(await readdir(root)).toEqual(["occupied"])
  expect(await readFile(join(target, "kept"), "utf8")).toBe("old")
})

test("a durable writeFileAtomic into a missing directory fails without creating it", async () => {
  const root = await scratch()
  await expect(
    writeFileAtomic(join(root, "missing", "state.json"), "new", { durable: true }),
  ).rejects.toMatchObject({ code: "ENOENT" })
  expect(await readdir(root)).toEqual([])
})

test("isMissingFileError accepts ENOENT alone", () => {
  expect(isMissingFileError(codedError("ENOENT"))).toBe(true)
  for (const code of ["ENOTDIR", "EACCES", "EIO"]) {
    expect(isMissingFileError(codedError(code))).toBe(false)
  }
  expect(isMissingFileError(new Error("plain"))).toBe(false)
  expect(isMissingFileError(undefined)).toBe(false)
})

test("unlessMissing falls back only for a missing file and rethrows every other failure", async () => {
  const root = await scratch()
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
})

test("unlessAbsent falls back for a missing file or a non-directory parent and rethrows the rest", async () => {
  const root = await scratch()
  await writeFile(join(root, "present"), "content")
  expect(await unlessAbsent(readFile(join(root, "present"), "utf8"), "")).toBe("content")
  expect(await unlessAbsent(readFile(join(root, "absent"), "utf8"))).toBeUndefined()
  // Unlike unlessMissing, a file used as a parent directory proves the path absent.
  expect(await unlessAbsent(readdir(join(root, "present", "child")), [])).toEqual([])
  const denied = codedError("EACCES")
  await expect(unlessAbsent(Promise.reject(denied), "")).rejects.toBe(denied)
})

test("canonicalPath follows a dangling link to its target so a write cannot escape through it", async () => {
  const root = await scratch()
  const checkout = join(root, "checkout")
  const outside = join(root, "outside")
  await mkdir(checkout)
  await mkdir(outside)
  const realOutside = await realpath(outside)
  await symlink(join(outside, "newfile"), join(checkout, "absolute-link"))
  await symlink("../outside/relative-file", join(checkout, "relative-link"))
  expect(await canonicalPath(join(checkout, "absolute-link"))).toBe(join(realOutside, "newfile"))
  expect(await canonicalPath(join(checkout, "relative-link"))).toBe(
    join(realOutside, "relative-file"),
  )
  // A missing segment below a dangling link keeps resolving through its target.
  expect(await canonicalPath(join(checkout, "absolute-link", "deeper"))).toBe(
    join(realOutside, "newfile", "deeper"),
  )
  // Absent plain paths still walk up to their existing ancestor.
  expect(await canonicalPath(join(checkout, "plain", "missing"))).toBe(
    join(await realpath(checkout), "plain", "missing"),
  )
})

test("canonicalPath fails closed with ELOOP on a dangling link chain it cannot resolve", async () => {
  const root = await scratch()
  await symlink(join(root, "b"), join(root, "a"))
  await symlink(join(root, "a"), join(root, "b"))
  await expect(canonicalPath(join(root, "a"))).rejects.toMatchObject({ code: "ELOOP" })
  expect(() => canonicalPathSync(join(root, "a"))).toThrow("too many symbolic links")
})

test("canonicalPaths rejects a link loop it cannot resolve instead of dropping that path", async () => {
  const root = await scratch()
  await symlink(join(root, "b"), join(root, "a"))
  await symlink(join(root, "a"), join(root, "b"))
  await expect(canonicalPaths([root, join(root, "a")])).rejects.toMatchObject({ code: "ELOOP" })
  expect(await canonicalPaths([root])).toEqual([await realpath(root)])
})

/**
 * A chain of `count` links where link i points at `missing/../link{i+1}`. The kernel stops at the absent
 * `missing` segment after one hop, so each link is followed by canonicalPath's own walk and the hop bound
 * is what ends the chain. The chain's last link points at a path that does not exist.
 */
async function lexicalChain(root: string, count: number): Promise<void> {
  await Promise.all(
    Array.from({ length: count }, (_, index) =>
      symlink(`missing/../link${index + 1}`, join(root, `link${index}`)),
    ),
  )
}

test("canonicalPath caps a chain of links at its hop bound, failing with ELOOP and the cap's message", async () => {
  const root = await scratch()
  // Links 0 to MAX_SYMLINK_HOPS: the walk follows MAX_SYMLINK_HOPS hops and refuses the link it cannot follow.
  await lexicalChain(root, MAX_SYMLINK_HOPS + 1)
  const capped = join(root, `link${MAX_SYMLINK_HOPS}`)
  const message = `${capped} is a symbolic link chain longer than ${MAX_SYMLINK_HOPS}`
  await expect(canonicalPath(join(root, "link0"))).rejects.toMatchObject({ code: "ELOOP", message })
  expect(() => canonicalPathSync(join(root, "link0"))).toThrow(message)
})

test("canonicalPath resolves a chain of exactly the hop bound to its missing target", async () => {
  const root = await scratch()
  await lexicalChain(root, MAX_SYMLINK_HOPS)
  const expected = join(await realpath(root), `link${MAX_SYMLINK_HOPS}`)
  expect(await canonicalPath(join(root, "link0"))).toBe(expected)
  expect(canonicalPathSync(join(root, "link0"))).toBe(expected)
})

test("canonicalPathSync resolves an absent path through its existing ancestor and a dangling link", async () => {
  const root = await scratch()
  const checkout = join(root, "checkout")
  const outside = join(root, "outside")
  await mkdir(join(checkout, "plain"), { recursive: true })
  await mkdir(outside)
  const realOutside = await realpath(outside)
  await symlink(join(outside, "newfile"), join(checkout, "absolute-link"))
  // Only an absent path walks upward: the missing segments hang off the deepest existing ancestor.
  expect(canonicalPathSync(join(checkout, "plain", "missing", "deeper"))).toBe(
    join(await realpath(checkout), "plain", "missing", "deeper"),
  )
  expect(canonicalPathSync(join(checkout, "absolute-link", "deeper"))).toBe(
    join(realOutside, "newfile", "deeper"),
  )
  // A failure that does not prove absence propagates instead of walking up.
  expect(() => canonicalPathSync(`${checkout}/bad\0name`)).toThrow()
})

test("a bounded state read returns a file within its bound and undefined when it is missing", async () => {
  const root = await realpath(await scratch())
  const path = join(root, "record.json")
  await writeFile(path, "{}")
  expect(await readBoundedStateFile(path, 2)).toBe("{}")
  expect(await readBoundedStateFile(join(root, "absent.json"), 2)).toBeUndefined()
})

test("a bounded state read refuses a file over its bound, a directory and a symbolic link", async () => {
  const root = await realpath(await scratch())
  const path = join(root, "record.json")
  await writeFile(path, "{}!")
  await expect(readBoundedStateFile(path, 2)).rejects.toThrow(`${path} exceeds 2 bytes`)
  await expect(readBoundedStateFile(root, 2)).rejects.toThrow(`${root} is not a regular file`)
  await symlink(path, join(root, "linked.json"))
  await expect(
    readBoundedStateFile(join(root, "linked.json"), LINK_READ_BOUND_BYTES),
  ).rejects.toThrow()
})

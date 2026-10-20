import { expect, test } from "bun:test"
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { pathPresent } from "../src/fsPath.ts"

/** Permission bits that deny every access to a directory's entries. */
const NO_ACCESS_MODE = 0o000
/** Permission bits that restore owner access for cleanup. */
const OWNER_ACCESS_MODE = 0o700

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

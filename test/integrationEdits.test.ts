import { afterEach, expect, test } from "bun:test"
import { chmod, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { commitAll, gitOk, revParse } from "../src/git.ts"
import { integrationEditsSnapshot } from "../src/integrationEdits.ts"

const roots: string[] = []
const EXECUTABLE_MODE = 0o755

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

test("interrupted edit snapshots cover staged/unstaged binary bytes, deletions, modes, symlinks and unusual untracked paths without changing Git state", async () => {
  const root = await mkdtemp(join(tmpdir(), "makina-integration-edits-"))
  roots.push(root)
  await gitOk(root, ["init", "-q", "-b", "develop"])
  await gitOk(root, ["config", "user.name", "test"])
  await gitOk(root, ["config", "user.email", "test@example.invalid"])
  await writeFile(join(root, "tracked.bin"), Buffer.from([0, 1]))
  await writeFile(join(root, "deleted.ts"), "will be removed\n")
  await commitAll(root, "test: initial integration baseline")
  const head = await revParse(root, "HEAD")
  const hashes = new Set<string>()
  const changed = async () => {
    const hash = await integrationEditsSnapshot(root)
    expect(hashes.has(hash)).toBe(false)
    hashes.add(hash)
  }
  await changed()
  await writeFile(join(root, "tracked.bin"), Buffer.from([1, 0]))
  await changed()
  await gitOk(root, ["add", "tracked.bin"])
  await changed()
  await writeFile(join(root, "tracked.bin"), Buffer.from([0, 1]))
  await changed()
  await rm(join(root, "deleted.ts"))
  await changed()
  const unusual = join(root, "new\nfile with spaces.bin")
  await writeFile(unusual, Buffer.from([0, 1]))
  await changed()
  await writeFile(unusual, Buffer.from([1, 0]))
  await changed()
  await chmod(unusual, EXECUTABLE_MODE)
  await changed()
  await symlink("tracked.bin", join(root, "link"))
  await changed()
  await rm(join(root, "link"))
  await symlink("deleted.ts", join(root, "link"))
  await changed()
  const index = (await gitOk(root, ["rev-parse", "--git-path", "index"])).trim()
  const before = await readFile(index)
  const status = await gitOk(root, ["status", "--porcelain"])
  expect(await integrationEditsSnapshot(root)).toBe(await integrationEditsSnapshot(root))
  expect(await readFile(index)).toEqual(before)
  expect(await gitOk(root, ["status", "--porcelain"])).toBe(status)
  expect(await revParse(root, "HEAD")).toBe(head)
})

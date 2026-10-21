import { afterEach, expect, test } from "bun:test"
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { commitAll, gitOk, revParse } from "../src/git.ts"
import {
  integrationEditsFingerprint,
  integrationEditsSnapshot,
  planRecordsDirty,
  protectedPlanRecordsDirty,
} from "../src/integrationEdits.ts"
import { EXECUTABLE_MODE, initTestRepository, removeFixtures } from "./execution.ts"

const roots: string[] = []
const SHA256_HEX = /^[0-9a-f]{64}$/u

afterEach(async () => {
  await removeFixtures(roots.splice(0))
})

test("interrupted edit snapshots cover staged/unstaged binary bytes, deletions, modes, symlinks and unusual untracked paths without changing Git state", async () => {
  const root = await mkdtemp(join(tmpdir(), "makina-integration-edits-"))
  roots.push(root)
  await initTestRepository(root, "develop")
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

async function repository(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "makina-integration-edits-"))
  roots.push(root)
  await initTestRepository(root, "develop")
  await mkdir(join(root, "docs/plans/0001-plan"), { recursive: true })
  await writeFile(join(root, "docs/plans/0001-plan/PLAN.md"), "# Plan\n")
  await writeFile(join(root, "tracked.ts"), "export {}\n")
  await commitAll(root, "test: plan records")
  return root
}

test.each([
  [
    "unstaged",
    async (root: string) => writeFile(join(root, "docs/plans/0001-plan/PLAN.md"), "x\n"),
  ],
  [
    "staged",
    async (root: string) => {
      await writeFile(join(root, "docs/plans/0001-plan/PLAN.md"), "x\n")
      await gitOk(root, ["add", "docs/plans"])
    },
  ],
  [
    "untracked",
    async (root: string) => writeFile(join(root, "docs/plans/0001-plan/NEW.md"), "x\n"),
  ],
  [
    "self-ignored",
    async (root: string) => {
      // A nested `.gitignore` that ignores itself hides the forged record from plain status.
      await writeFile(join(root, "docs/plans/0001-plan/.gitignore"), "*\n")
      await writeFile(join(root, "docs/plans/0001-plan/AUTHORIZATION.md"), "forged\n")
      expect(await gitOk(root, ["status", "--porcelain", "--untracked-files=all"])).toBe(
        " M tracked.ts\n",
      )
    },
  ],
])("snapshots refuse %s protected plan-record edits", async (_kind, edit) => {
  const root = await repository()
  await writeFile(join(root, "tracked.ts"), "export const ok = true\n")
  expect(await protectedPlanRecordsDirty(root)).toBe(false)
  await integrationEditsSnapshot(root)
  await edit(root)
  expect(await protectedPlanRecordsDirty(root)).toBe(true)
  await expect(integrationEditsSnapshot(root)).rejects.toThrow(
    "refused: interrupted integration edits change protected plan records",
  )
  // The fingerprint itself never judges ownership; admission pins the dirty records too.
  expect(await integrationEditsFingerprint(root)).toMatch(SHA256_HEX)
})

test("fingerprints refuse an untracked nested repository instead of silently skipping its bytes", async () => {
  const root = await repository()
  const nested = join(root, "vendor/nested")
  await mkdir(nested, { recursive: true })
  await gitOk(nested, ["init", "-q"])
  expect(
    (await gitOk(root, ["ls-files", "--others", "--exclude-standard", "-z"])).split("\0"),
  ).toContain("vendor/nested/")
  await expect(integrationEditsFingerprint(root)).rejects.toThrow(
    "refused: unsupported interrupted integration file: vendor/nested/",
  )
})

test("fingerprints pin HEAD even when a new commit leaves every relative diff unchanged", async () => {
  const root = await repository()
  await writeFile(join(root, "tracked.ts"), "export const dirty = true\n")
  const before = await integrationEditsFingerprint(root)
  const diff = await gitOk(root, ["diff", "HEAD"])
  await gitOk(root, ["commit", "--allow-empty", "-qm", "test: same tree, new HEAD"])
  expect(await gitOk(root, ["diff", "HEAD"])).toBe(diff)
  expect(await integrationEditsFingerprint(root)).not.toBe(before)
})

test("fingerprints ignore user diff color, external diff and textconv configuration", async () => {
  const root = await repository()
  await writeFile(join(root, "tracked.ts"), "export const changed = true\n")
  const plain = await integrationEditsFingerprint(root)
  await mkdir(join(root, ".git/info"), { recursive: true })
  await writeFile(join(root, ".git/info/attributes"), "*.ts diff=noisy\n")
  await gitOk(root, ["config", "color.ui", "always"])
  await gitOk(root, ["config", "diff.external", "false"])
  await gitOk(root, ["config", "diff.noisy.textconv", "date +%s%N"])
  expect(await integrationEditsFingerprint(root)).toBe(plain)
})

test("plan-record dirt checks match literal paths and list self-ignored forged records", async () => {
  const root = await mkdtemp(join(tmpdir(), "makina-record-dirt-"))
  roots.push(root)
  await initTestRepository(root)
  const record = join(root, "docs", "plans", "001-a")
  await mkdir(record, { recursive: true })
  await writeFile(join(record, "PLAN.md"), "# a\n")
  await commitAll(root, "test: plan record")
  expect(await planRecordsDirty(root, "docs/plans/001-a")).toBe(false)
  await mkdir(join(root, "docs", "plans", "002-b"))
  await writeFile(join(root, "docs", "plans", "002-b", "PLAN.md"), "# b\n")
  // A glob-shaped record path names no record, so a sibling's change stays out of scope.
  expect(await planRecordsDirty(root, "docs/plans/00*")).toBe(false)
  expect(await planRecordsDirty(root, "docs/plans/002-b")).toBe(true)
  await writeFile(join(record, ".gitignore"), "*\n")
  await writeFile(join(record, "AUTHORIZATION.md"), "forged\n")
  expect(await planRecordsDirty(root, "docs/plans/001-a/AUTHORIZATION.md")).toBe(true)
})

import { afterEach, expect, test } from "bun:test"
import { mkdir, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { listWorktrees, parseWorktreeListing } from "../src/gitWorktree.ts"
import { removeFixtures } from "./execution.ts"
import { gitDirectories, repository } from "./gitFixtures.ts"

/** Long enough for a listing's first reading to meet the half-written registration. */
const HALF_WRITTEN_MS = 30

afterEach(() => removeFixtures(gitDirectories.splice(0)))

/**
 * A registration a listing cannot read. Git dies on a `commondir` that exists and then cannot be read,
 * which a remove in flight does for an instant; a directory in its place holds that state still.
 */
async function halfWrittenRegistration(root: string): Promise<string> {
  const registration = join(root, ".git", "worktrees", "half-written")
  await mkdir(join(registration, "commondir"), { recursive: true })
  await writeFile(join(registration, "gitdir"), join(root, "half-written", ".git"))
  return registration
}

test("a listing waits out a registration another checkout has half written", async () => {
  const { root } = await repository()
  const registration = await halfWrittenRegistration(root)
  const listing = listWorktrees(root)
  await Bun.sleep(HALF_WRITTEN_MS)
  await rm(registration, { recursive: true })
  expect(parseWorktreeListing(await listing)).toHaveLength(1)
})

test("a registration that stays unreadable fails the listing and names it", async () => {
  const { root } = await repository()
  await halfWrittenRegistration(root)
  await expect(listWorktrees(root)).rejects.toThrow("commondir")
})

import { expect, test } from "bun:test"
import { mkdir, realpath, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { git, gitOk } from "../src/git.ts"
import { GIT_CONFIG_UNSET_EXIT_CODE } from "../src/gitRepository.ts"
import { commitAll } from "../src/gitTree.ts"
import { roleConfinement } from "../src/roleConfinement.ts"
import { signingTrees } from "../src/roleSigning.ts"
import { initTestRepository, scratchDirectories } from "./execution.ts"

const scratch = scratchDirectories("makina-role-signing-")

test("an SSH signing key under a home directory whose path holds replacement patterns is kept at its real path", async () => {
  const root = await scratch()
  await initTestRepository(root)
  await writeFile(join(root, "README.md"), "fixture\n")
  await commitAll(root, "test: seed repository")
  await gitOk(root, ["config", "gpg.format", "ssh"])
  await gitOk(root, ["config", "commit.gpgsign", "true"])
  await gitOk(root, ["config", "user.signingkey", "~/.ssh/key"])
  const home = join(root, "home$&x")
  await mkdir(join(home, ".ssh"), { recursive: true })
  await writeFile(join(home, ".ssh", "key"), "key\n")
  const confinement = await roleConfinement(root)

  const trees = await signingTrees(confinement, {}, home)

  expect(trees.readable).toEqual([await realpath(join(home, ".ssh", "key"))])
  expect(trees.writable).toEqual([])
})

test("a key Git reports unset is absent: its exit status is the one the signing code reads as unset", async () => {
  const root = await scratch()
  await initTestRepository(root)
  const unset = await git(root, ["config", "--get", "user.signingkey"])
  expect(unset.code).toBe(GIT_CONFIG_UNSET_EXIT_CODE)
  const trees = await signingTrees(await roleConfinement(root), {}, root)
  expect(trees).toEqual({ writable: [], readable: [] })
})

/**
 * What the host makes in the shared Git directory of a main working tree's role (hostConfigurationHold.ts), so
 * that bubblewrap, which binds only what exists, holds the two paths a role would otherwise create there.
 */
import { describe, expect, test } from "bun:test"
import { chmod, lstat, mkdir, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { PERMISSION_MODULUS } from "../src/fsPath.ts"
import { prepareHostConfiguration } from "../src/hostConfigurationHold.ts"
import { READ_WRITE_MODE } from "./execution.ts"
import { linkedCheckout } from "./hostConfigurationFixture.ts"

/** The mode of the directory the host makes: what `git init` makes. */
const DIRECTORY_MODE = 0o755

/** The shared Git directory of the fixture repository, with neither path the host makes in it. */
async function bareGitDirectory() {
  const { root, checkout } = await linkedCheckout()
  const gitDirectory = join(root, ".git")
  await rm(join(gitDirectory, "hooks"), { recursive: true, force: true })
  await rm(join(gitDirectory, "config.worktree"), { force: true })
  return { root, checkout, gitDirectory }
}

/** The permission bits of `path`, read without following a link. */
async function permissionsOf(path: string): Promise<number> {
  return (await lstat(path)).mode % PERMISSION_MODULUS
}

describe("the shared Git directory of a main working tree's role, under bubblewrap", () => {
  test("gets an empty config.worktree and an empty hooks directory where it has neither, and no commondir", async () => {
    const { root, gitDirectory } = await bareGitDirectory()
    const before = await readdir(gitDirectory)
    await prepareHostConfiguration(root, "linux")
    const worktree = join(gitDirectory, "config.worktree")
    expect((await lstat(worktree)).isFile()).toBe(true)
    expect((await lstat(worktree)).size).toBe(0)
    expect(await permissionsOf(worktree)).toBe(READ_WRITE_MODE)
    expect((await lstat(join(gitDirectory, "hooks"))).isDirectory()).toBe(true)
    expect(await readdir(join(gitDirectory, "hooks"))).toEqual([])
    expect(await permissionsOf(join(gitDirectory, "hooks"))).toBe(DIRECTORY_MODE)
    // A file named commondir would redirect Git, so none is made; nothing else is either.
    expect((await readdir(gitDirectory)).filter((name) => !before.includes(name)).sort()).toEqual([
      "config.worktree",
      "hooks",
    ])
  })

  test("is made once: a second preparation changes nothing", async () => {
    const { root, gitDirectory } = await bareGitDirectory()
    await prepareHostConfiguration(root, "linux")
    await writeFile(join(gitDirectory, "config.worktree"), "[core]\n\tbare = false\n")
    await mkdir(join(gitDirectory, "hooks", "kept"))
    await prepareHostConfiguration(root, "linux")
    expect(await readFile(join(gitDirectory, "config.worktree"), "utf8")).toBe(
      "[core]\n\tbare = false\n",
    )
    expect(await readdir(join(gitDirectory, "hooks"))).toEqual(["kept"])
  })
})

describe("what is already in the shared Git directory of a main working tree's role", () => {
  test("leaves a file, a directory or a link already at either name as it is", async () => {
    const { root, gitDirectory } = await bareGitDirectory()
    await symlink("nowhere", join(gitDirectory, "config.worktree"))
    await writeFile(join(gitDirectory, "hooks"), "a file where the directory goes\n")
    await prepareHostConfiguration(root, "linux")
    expect((await lstat(join(gitDirectory, "config.worktree"))).isSymbolicLink()).toBe(true)
    expect((await lstat(join(gitDirectory, "hooks"))).isFile()).toBe(true)
    await rm(join(gitDirectory, "hooks"))
    await symlink("elsewhere", join(gitDirectory, "hooks"))
    await prepareHostConfiguration(root, "linux")
    expect((await lstat(join(gitDirectory, "hooks"))).isSymbolicLink()).toBe(true)
  })

  test("keeps a hooks directory the person has, samples and all", async () => {
    const { root, gitDirectory } = await bareGitDirectory()
    await mkdir(join(gitDirectory, "hooks"))
    await writeFile(join(gitDirectory, "hooks", "pre-commit.sample"), "#!/bin/sh\n")
    await chmod(join(gitDirectory, "hooks"), DIRECTORY_MODE)
    await prepareHostConfiguration(root, "linux")
    expect(await readdir(join(gitDirectory, "hooks"))).toEqual(["pre-commit.sample"])
  })

  test("is made on no other platform, and not in a linked checkout's role's shared directory", async () => {
    const { root, checkout, gitDirectory } = await bareGitDirectory()
    await prepareHostConfiguration(root, "macos")
    expect(await readdir(gitDirectory)).not.toContain("config.worktree")
    expect(await readdir(gitDirectory)).not.toContain("hooks")
    await prepareHostConfiguration(checkout, "linux")
    expect(await readdir(gitDirectory)).not.toContain("config.worktree")
    expect(await readdir(gitDirectory)).not.toContain("hooks")
  })

  test("is not made, and nothing fails, for a directory that is no repository", async () => {
    const { root } = await bareGitDirectory()
    const outside = join(root, "..", "no-repository")
    await mkdir(outside)
    await prepareHostConfiguration(outside, "linux")
    expect(await readdir(outside)).toEqual([])
  })
})

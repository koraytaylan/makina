/**
 * Unit tests for the per-user state home and the repository keys that name
 * per-repository state beneath it.
 */
import { afterEach, describe, expect, test } from "bun:test"
import { mkdtemp, realpath, rm, symlink } from "node:fs/promises"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"
import process from "node:process"
import { gitOk } from "../src/git.ts"
import { makinaStateHome, repoKey, repositoryIdentity } from "../src/stateHome.ts"

/** The fallback key of a root path whose basename is empty. */
const ROOT_PATH_KEY = /^repo-[0-9a-f]{8}$/u
const roots: string[] = []

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

async function scratch(): Promise<string> {
  const root = await realpath(await mkdtemp(join(tmpdir(), "makina-state-home-")))
  roots.push(root)
  return root
}

async function repository(parent: string): Promise<string> {
  const root = join(parent, "main")
  await gitOk(parent, ["init", "-q", "-b", "main", root])
  await gitOk(root, [
    "-c",
    "user.name=test",
    "-c",
    "user.email=test@example.invalid",
    "commit",
    "-q",
    "--allow-empty",
    "-m",
    "test: seed",
  ])
  return root
}

describe("state home", () => {
  test("makinaStateHome honors XDG_STATE_HOME and otherwise defaults under ~/.local/state", () => {
    const previous = process.env.XDG_STATE_HOME
    try {
      process.env.XDG_STATE_HOME = join(tmpdir(), "makina-xdg-check")
      expect(makinaStateHome()).toBe(join(tmpdir(), "makina-xdg-check", "makina"))
      // An empty value is unset, never a relative state root.
      process.env.XDG_STATE_HOME = ""
      expect(makinaStateHome()).toBe(join(homedir(), ".local", "state", "makina"))
      delete process.env.XDG_STATE_HOME
      expect(makinaStateHome()).toBe(join(homedir(), ".local", "state", "makina"))
    } finally {
      if (previous === undefined) delete process.env.XDG_STATE_HOME
      else process.env.XDG_STATE_HOME = previous
    }
  })

  test("repoKey is a readable name plus a stable eight-hex root-path hash", () => {
    expect(repoKey("/a/b")).toBe("b-a51458f8")
    expect(repoKey("/home/me/Workspace/my repo")).toBe("my-repo-f3af2ee5")
    // The key hashes the resolved path, so equivalent spellings share it.
    expect(repoKey("/a/./c/../b/")).toBe("b-a51458f8")
    expect(repoKey("/")).toMatch(ROOT_PATH_KEY)
  })
})

describe("repository identity", () => {
  test("the main worktree keeps its spelling and a linked worktree shares it", async () => {
    const parent = await scratch()
    const root = await repository(parent)
    expect(await repositoryIdentity(root)).toBe(root)
    const linked = join(parent, "linked")
    await gitOk(root, ["worktree", "add", "-q", "-b", "linked", linked])
    expect(await repositoryIdentity(linked)).toBe(root)
    // A symlinked spelling of the main worktree is kept as given.
    const alias = join(parent, "alias")
    await symlink(root, alias)
    expect(await repositoryIdentity(alias)).toBe(alias)
  })

  test("a bare repository is keyed on its common directory and a non-repository on itself", async () => {
    const parent = await scratch()
    const bare = join(parent, "bare.git")
    await gitOk(parent, ["init", "-q", "--bare", bare])
    expect(await repositoryIdentity(bare)).toBe(bare)
    const outside = join(parent, "absent")
    expect(await repositoryIdentity(outside)).toBe(outside)
  })
})

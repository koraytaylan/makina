/**
 * Unit tests for the per-user state home and the repository keys that name
 * per-repository state beneath it.
 */
import { describe, expect, test } from "bun:test"
import { mkdir, realpath, symlink } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"
import process from "node:process"
import { fixtureScratchRoot } from "../src/execution.ts"
import { gitOk } from "../src/git.ts"
import { HOST_TREES } from "../src/roleHomeTrees.ts"
import {
  MAKINA_STATE_DIRECTORY,
  makinaStateHome,
  repoKey,
  repositoryIdentity,
  XDG_DATA_DEFAULT,
  XDG_STATE_DEFAULT,
} from "../src/stateHome.ts"
import { assignEnv, captureEnv } from "./env.ts"
import { initTestRepository, scratchDirectories } from "./execution.ts"

/** The fallback key of a root path whose basename is empty. */
const ROOT_PATH_KEY = /^repo-[0-9a-f]{8}$/u
const scratchDirectory = scratchDirectories("makina-state-home-")

/** A fresh scratch directory by its canonical path, as the repository resolvers report it. */
async function scratch(): Promise<string> {
  return realpath(await scratchDirectory())
}

async function repository(parent: string): Promise<string> {
  const root = join(parent, "main")
  await mkdir(root)
  await initTestRepository(root)
  await gitOk(root, ["commit", "-q", "--allow-empty", "-m", "test: seed"])
  return root
}

describe("state home", () => {
  test("makinaStateHome honors XDG_STATE_HOME and otherwise defaults under ~/.local/state", () => {
    const restoreEnv = captureEnv(["XDG_STATE_HOME"])
    try {
      process.env.XDG_STATE_HOME = join(fixtureScratchRoot(), "makina-xdg-check")
      expect(makinaStateHome()).toBe(join(fixtureScratchRoot(), "makina-xdg-check", "makina"))
      // An empty value is unset, never a relative state root.
      process.env.XDG_STATE_HOME = ""
      expect(makinaStateHome()).toBe(join(homedir(), ".local", "state", "makina"))
      delete process.env.XDG_STATE_HOME
      expect(makinaStateHome()).toBe(join(homedir(), ".local", "state", "makina"))
    } finally {
      restoreEnv()
    }
  })

  test("role host trees bind the default state home that makinaStateHome resolves", () => {
    // The default home-relative state tree is the one role shells must hide; it is the
    // directory makinaStateHome resolves to when XDG_STATE_HOME is unset.
    const restoreEnv = captureEnv(["XDG_STATE_HOME"])
    try {
      assignEnv("XDG_STATE_HOME", undefined)
      expect(makinaStateHome()).toBe(join(homedir(), ...XDG_STATE_DEFAULT, MAKINA_STATE_DIRECTORY))
      expect(HOST_TREES).toContainEqual([...XDG_STATE_DEFAULT, MAKINA_STATE_DIRECTORY])
      expect(HOST_TREES).toContainEqual([...XDG_DATA_DEFAULT, MAKINA_STATE_DIRECTORY])
    } finally {
      restoreEnv()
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

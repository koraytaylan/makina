/**
 * Unit tests for the per-user state home and the repository keys that name
 * per-repository state beneath it.
 */
import { describe, expect, test } from "bun:test"
import { mkdir, realpath, rm, symlink, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"
import { fixtureScratchRoot } from "../src/execution.ts"
import { PATH_KEY, XDG_DATA_HOME_KEY, XDG_STATE_HOME_KEY } from "../src/externalKeys.ts"
import { gitOk } from "../src/git.ts"
import { HOST_TREES } from "../src/roleHomeTrees.ts"
import {
  MAKINA_STATE_DIRECTORY,
  makinaStateHome,
  repoKey,
  repositoryIdentity,
  XDG_DATA_DEFAULT,
  XDG_STATE_DEFAULT,
  xdgDataHome,
} from "../src/stateHome.ts"
import { assignEnv, captureEnv, withEnv } from "./env.ts"
import { initTestRepository, scratchDirectories } from "./execution.ts"
import { programStub } from "./programStub.ts"

/** Git's variable that names the directories above which it looks for no repository. */
const GIT_CEILING_DIRECTORIES_KEY = "GIT_CEILING_DIRECTORIES"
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
      assignEnv("XDG_STATE_HOME", join(fixtureScratchRoot(), "makina-xdg-check"))
      expect(makinaStateHome()).toBe(join(fixtureScratchRoot(), "makina-xdg-check", "makina"))
      // An empty value is unset, never a relative state root.
      assignEnv("XDG_STATE_HOME", "")
      expect(makinaStateHome()).toBe(join(homedir(), ".local", "state", "makina"))
      assignEnv("XDG_STATE_HOME", undefined)
      expect(makinaStateHome()).toBe(join(homedir(), ".local", "state", "makina"))
    } finally {
      restoreEnv()
    }
  })

  test("a relative XDG_STATE_HOME or XDG_DATA_HOME is ignored, so neither home lies under the working directory", () => {
    const restoreEnv = captureEnv([XDG_STATE_HOME_KEY, XDG_DATA_HOME_KEY])
    try {
      assignEnv(XDG_STATE_HOME_KEY, "relative/state")
      assignEnv(XDG_DATA_HOME_KEY, "relative/data")
      expect(makinaStateHome()).toBe(join(homedir(), ...XDG_STATE_DEFAULT, MAKINA_STATE_DIRECTORY))
      expect(xdgDataHome()).toBe(join(homedir(), ...XDG_DATA_DEFAULT))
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
    const absent = join(parent, "absent")
    expect(await repositoryIdentity(absent)).toBe(absent)
    // Git's own answer that a directory lies in no repository, whatever holds the fixtures.
    const plain = join(parent, "plain")
    await mkdir(plain)
    await withEnv({ [GIT_CEILING_DIRECTORIES_KEY]: parent }, async () => {
      expect(await repositoryIdentity(plain)).toBe(plain)
    })
  })

  test("a Git that cannot run in a linked worktree is a failure, never that worktree's own identity", async () => {
    const parent = await scratch()
    const root = await repository(parent)
    const linked = join(parent, "linked")
    await gitOk(root, ["worktree", "add", "-q", "-b", "linked", linked])
    const killed = await programStub("git", "kill -KILL $$")
    await withEnv({ [PATH_KEY]: killed }, async () => {
      await expect(repositoryIdentity(linked)).rejects.toThrow("terminated by SIGKILL")
    })
    expect(await repositoryIdentity(linked)).toBe(root)
  })

  test("a shared Git directory Git cannot name inside a work tree is a failure, never no repository", async () => {
    const tree = await scratch()
    // Git as a tree whose shared directory cannot be read: it names the work tree and fails the other query.
    const refusing = await programStub(
      "git",
      'case "$*" in *--git-common-dir*) echo "shared directory unreadable" >&2; exit 128;; esac; pwd',
    )
    await withEnv({ [PATH_KEY]: refusing }, async () => {
      await expect(repositoryIdentity(tree)).rejects.toThrow(
        `--git-common-dir failed in ${tree}: shared directory unreadable`,
      )
    })
  })
})

test("repositoryIdentity stat-validated cache avoids repeating git queries while invalidating when .git changes", async () => {
  const parent = await scratch()
  const root = await repository(parent)
  const other = await repository(await scratch())
  const linked = join(parent, "linked")
  await gitOk(root, ["worktree", "add", "-q", "-b", "linked", linked])
  expect(await repositoryIdentity(linked)).toBe(root)
  const failing = await programStub("git", "echo should-not-run >&2; exit 1")
  await withEnv({ [PATH_KEY]: failing }, async () => {
    expect(await repositoryIdentity(linked)).toBe(root)
  })
  await rm(linked, { recursive: true, force: true })
  await gitOk(other, ["worktree", "add", "-q", "-b", "rebound", linked])
  expect(await repositoryIdentity(linked)).toBe(other)
})

test("repositoryIdentity cache for a main worktree stays valid across internal .git file mutations", async () => {
  const parent = await scratch()
  const root = await repository(parent)
  expect(await repositoryIdentity(root)).toBe(root)
  const marker = join(root, ".git", "CACHE_TEST_MARKER")
  await writeFile(marker, "1\n")
  await rm(marker, { force: true })
  const failing = await programStub("git", "echo should-not-run >&2; exit 1")
  await withEnv({ [PATH_KEY]: failing }, async () => {
    expect(await repositoryIdentity(root)).toBe(root)
  })
})

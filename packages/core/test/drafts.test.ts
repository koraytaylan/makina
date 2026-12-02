/**
 * Unit tests for the draft staging helpers: per-repository staging keys
 * and argument matching.
 */
import { afterEach, describe, expect, test } from "bun:test"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { basename, dirname, join } from "node:path"
import process from "node:process"
import { draftsBase, draftsDir, listDrafts, matchDraftNames } from "../src/drafts.ts"
import { fixtureScratchRoot } from "../src/execution.ts"
import { MAKINA_DRAFTS_DIR_KEY, XDG_STATE_HOME_KEY } from "../src/externalKeys.ts"
import { PLAN_DOCUMENTS } from "../src/planPaths.ts"
import { makinaStateHome, repoKey } from "../src/stateHome.ts"
import { assignEnv, captureEnv, withEnv } from "./env.ts"

let base = ""
const restoreEnv = captureEnv(["MAKINA_DRAFTS_DIR"])

afterEach(async () => {
  restoreEnv()
  if (base) {
    await rm(base, { recursive: true, force: true })
  }
  base = ""
})

describe("draft staging layout", () => {
  test("draftsBase honors MAKINA_DRAFTS_DIR", () => {
    assignEnv("MAKINA_DRAFTS_DIR", join(fixtureScratchRoot(), "makina-base-check"))
    expect(draftsBase()).toBe(join(fixtureScratchRoot(), "makina-base-check"))
  })

  test("drafts default beneath the Makina state home", async () => {
    const env = {
      [XDG_STATE_HOME_KEY]: join(fixtureScratchRoot(), "makina-xdg-check"),
      [MAKINA_DRAFTS_DIR_KEY]: undefined,
    }
    await withEnv(env, () => {
      expect(draftsBase()).toBe(join(makinaStateHome(), "drafts"))
      return Promise.resolve()
    })
    expect(PLAN_DOCUMENTS).toEqual(["PLAN.md", "ARCHITECTURE.md", "STATUS.md"])
  })

  test("draftsDir keys per repository: readable name plus a root-path hash", () => {
    assignEnv("MAKINA_DRAFTS_DIR", join(fixtureScratchRoot(), "makina-key-check"))
    const dir = draftsDir("/home/me/Workspace/my repo")
    expect(dir.startsWith(draftsBase())).toBe(true)
    expect(dir).toContain("my-repo-")
    // Stable per root, distinct across roots.
    expect(draftsDir("/home/me/Workspace/my repo")).toBe(dir)
    expect(draftsDir("/home/me/Workspace/other")).not.toBe(dir)
    expect(dir).toBe(join(draftsBase(), repoKey("/home/me/Workspace/my repo")))
  })

  test("listDrafts returns staged NNNN-slug names, sorted", async () => {
    base = join(fixtureScratchRoot(), `makina-drafts-list-${crypto.randomUUID()}`)
    assignEnv("MAKINA_DRAFTS_DIR", base)
    const root = "/repo/list-check"
    const staging = draftsDir(root)
    await mkdir(join(staging, "0005-second"), { recursive: true })
    await mkdir(join(staging, "0004-first"), { recursive: true })
    await mkdir(join(staging, "not-a-draft"), { recursive: true })
    expect(await listDrafts(root)).toEqual(["0004-first", "0005-second"])
  })

  test("listDrafts treats a missing staging area as empty but fails closed on other read errors", async () => {
    base = join(fixtureScratchRoot(), `makina-drafts-unreadable-${crypto.randomUUID()}`)
    assignEnv("MAKINA_DRAFTS_DIR", base)
    const root = "/repo/unreadable-check"
    expect(await listDrafts(root)).toEqual([])
    // A file where the staging directory belongs is a read failure, never "no drafts".
    const staging = draftsDir(root)
    await mkdir(dirname(staging), { recursive: true })
    await writeFile(staging, "not a directory")
    await expect(listDrafts(root)).rejects.toMatchObject({ code: "ENOTDIR" })
  })
})

describe("draft argument matching", () => {
  const drafts = ["0004-add-math", "0005-other"]
  const staging = "/staging/repo-abc12345"

  test("matches by full name", () => {
    expect(matchDraftNames(drafts, "0004-add-math", staging)).toEqual(["0004-add-math"])
  })

  test("matches by number, padded or not", () => {
    expect(matchDraftNames(drafts, "4", staging)).toEqual(["0004-add-math"])
    expect(matchDraftNames(drafts, "0005", staging)).toEqual(["0005-other"])
    expect(matchDraftNames(drafts, "04", staging)).toEqual(["0004-add-math"])
    expect(matchDraftNames(drafts, "00004", staging)).toEqual(["0004-add-math"])
  })

  test("matches by a path inside the staging area", () => {
    expect(matchDraftNames(drafts, join(staging, "0005-other"), staging)).toEqual(["0005-other"])
    expect(matchDraftNames(drafts, "0005-other/", staging)).toEqual(["0005-other"])
  })

  test("a number shared by several drafts matches each of them, while full names stay exact", () => {
    const shared = ["0004-alpha", "0004-beta", "0005-other"]
    expect(matchDraftNames(shared, "4", staging)).toEqual(["0004-alpha", "0004-beta"])
    expect(matchDraftNames(shared, "0004", staging)).toEqual(["0004-alpha", "0004-beta"])
    expect(matchDraftNames(shared, "0004-beta", staging)).toEqual(["0004-beta"])
    expect(matchDraftNames(shared, join(staging, "0004-alpha"), staging)).toEqual(["0004-alpha"])
  })

  test("unknown arguments match nothing", () => {
    expect(matchDraftNames(drafts, "9999", staging)).toEqual([])
    expect(matchDraftNames(drafts, "nope", staging)).toEqual([])
    // A non-numeric argument never selects by number prefix.
    expect(matchDraftNames(drafts, "0004-add", staging)).toEqual([])
    expect(matchDraftNames(drafts, "/elsewhere/0004-add-math", staging)).toEqual([])
  })

  test("a relative path resolves only against the staging area, never the process cwd", async () => {
    await mkdir(fixtureScratchRoot(), { recursive: true })
    const parent = await mkdtemp(join(fixtureScratchRoot(), "drafts-cwd-"))
    const local = join(parent, "repo-abc12345")
    await mkdir(join(local, "0005-other"), { recursive: true })
    const cwd = process.cwd()
    try {
      // From the staging parent this argument names a staged draft, but only lexically
      // through the server process cwd, which is unrelated to the invoking session.
      process.chdir(parent)
      const viaCwd = join(basename(local), "0005-other")
      expect(matchDraftNames(drafts, viaCwd, local)).toEqual([])
      expect(matchDraftNames(drafts, "./0005-other", local)).toEqual(["0005-other"])
    } finally {
      process.chdir(cwd)
      await rm(parent, { recursive: true, force: true })
    }
  })
})

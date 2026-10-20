/**
 * Unit tests for the draft staging helpers: per-repository staging keys,
 * argument matching, review ordering, and draft file collection.
 */
import { afterEach, describe, expect, test } from "bun:test"
import { mkdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import process from "node:process"
import {
  collectDraftFiles,
  draftsBase,
  draftsDir,
  listDrafts,
  makinaStateHome,
  matchDraftName,
  planDocOrder,
  repoKey,
} from "../src/drafts.ts"
import { PLAN_DOCUMENTS } from "../src/planPaths.ts"

const regexPattern1 = /^b-[0-9a-f]{8}$/u

let base = ""

afterEach(async () => {
  delete process.env.MAKINA_DRAFTS_DIR
  if (base) {
    await rm(base, { recursive: true, force: true })
  }
  base = ""
})

describe("draft staging layout", () => {
  test("draftsBase honors MAKINA_DRAFTS_DIR", () => {
    process.env.MAKINA_DRAFTS_DIR = join(tmpdir(), "makina-base-check")
    expect(draftsBase()).toBe(join(tmpdir(), "makina-base-check"))
  })

  test("makinaStateHome honors XDG_STATE_HOME and drafts default beneath it", () => {
    const previous = process.env.XDG_STATE_HOME
    try {
      process.env.XDG_STATE_HOME = join(tmpdir(), "makina-xdg-check")
      expect(makinaStateHome()).toBe(join(tmpdir(), "makina-xdg-check", "makina"))
      expect(draftsBase()).toBe(join(makinaStateHome(), "drafts"))
    } finally {
      if (previous === undefined) {
        delete process.env.XDG_STATE_HOME
      } else {
        process.env.XDG_STATE_HOME = previous
      }
    }
    expect(PLAN_DOCUMENTS).toEqual(["PLAN.md", "ARCHITECTURE.md", "STATUS.md"])
  })

  test("draftsDir keys per repository: readable name plus a root-path hash", () => {
    process.env.MAKINA_DRAFTS_DIR = join(tmpdir(), "makina-key-check")
    const dir = draftsDir("/home/me/Workspace/my repo")
    expect(dir.startsWith(draftsBase())).toBe(true)
    expect(dir).toContain("my-repo-")
    // Stable per root, distinct across roots.
    expect(draftsDir("/home/me/Workspace/my repo")).toBe(dir)
    expect(draftsDir("/home/me/Workspace/other")).not.toBe(dir)
    expect(repoKey("/a/b")).toMatch(regexPattern1)
  })

  test("listDrafts returns staged NNNN-slug names, sorted", async () => {
    base = join(tmpdir(), `makina-drafts-list-${crypto.randomUUID()}`)
    process.env.MAKINA_DRAFTS_DIR = base
    const root = "/repo/list-check"
    const staging = draftsDir(root)
    await mkdir(join(staging, "0005-second"), { recursive: true })
    await mkdir(join(staging, "0004-first"), { recursive: true })
    await mkdir(join(staging, "not-a-draft"), { recursive: true })
    expect(await listDrafts(root)).toEqual(["0004-first", "0005-second"])
  })

  test("listDrafts treats a missing staging area as empty but fails closed on other read errors", async () => {
    base = join(tmpdir(), `makina-drafts-unreadable-${crypto.randomUUID()}`)
    process.env.MAKINA_DRAFTS_DIR = base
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
    expect(matchDraftName(drafts, "0004-add-math", staging)).toBe("0004-add-math")
  })

  test("matches by number, padded or not", () => {
    expect(matchDraftName(drafts, "4", staging)).toBe("0004-add-math")
    expect(matchDraftName(drafts, "0005", staging)).toBe("0005-other")
    expect(matchDraftName(drafts, "04", staging)).toBe("0004-add-math")
  })

  test("matches by a path inside the staging area", () => {
    expect(matchDraftName(drafts, join(staging, "0005-other"), staging)).toBe("0005-other")
    expect(matchDraftName(drafts, "0005-other/", staging)).toBe("0005-other")
  })

  test("unknown arguments match nothing", () => {
    expect(matchDraftName(drafts, "9999", staging)).toBeUndefined()
    // Longer than the plan-number width: no four-digit draft can carry it as its prefix.
    expect(matchDraftName(drafts, "00004", staging)).toBeUndefined()
    expect(matchDraftName(drafts, "nope", staging)).toBeUndefined()
    // A non-numeric argument never selects by number prefix.
    expect(matchDraftName(drafts, "0004-add", staging)).toBeUndefined()
    expect(matchDraftName(drafts, "/elsewhere/0004-add-math", staging)).toBeUndefined()
  })
})

describe("review ordering", () => {
  test("planDocOrder puts plan documents first, then task packets, then the rest", () => {
    expect(
      planDocOrder([
        "tasks/0102-b.md",
        "notes.md",
        "STATUS.md",
        "tasks/0101-a.md",
        "PLAN.md",
        "ARCHITECTURE.md",
      ]),
    ).toEqual([
      "PLAN.md",
      "ARCHITECTURE.md",
      "STATUS.md",
      "tasks/0101-a.md",
      "tasks/0102-b.md",
      "notes.md",
    ])
  })

  test("collectDraftFiles walks a draft directory into review-ordered relative paths", async () => {
    base = join(tmpdir(), `makina-draft-files-${crypto.randomUUID()}`)
    const dir = join(base, "0004-x")
    await mkdir(join(dir, "tasks"), { recursive: true })
    await writeFile(join(dir, "STATUS.md"), "# status\n")
    await writeFile(join(dir, "PLAN.md"), "# scope\n")
    await writeFile(join(dir, "ARCHITECTURE.md"), "# arch\n")
    await writeFile(join(dir, "tasks", "0101-a.md"), "a\n")
    await writeFile(join(dir, "tasks", "0201-b.md"), "b\n")
    expect(await collectDraftFiles(dir)).toEqual([
      "PLAN.md",
      "ARCHITECTURE.md",
      "STATUS.md",
      "tasks/0101-a.md",
      "tasks/0201-b.md",
    ])
  })
})

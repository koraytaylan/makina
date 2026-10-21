/**
 * Refusals outside a git repository: every entry point must fail fast with a
 * clear message, before any session turn is submitted (no model spend) and
 * before any raw git error escapes.
 */
import { afterEach, describe, expect, test } from "bun:test"
import { existsSync } from "node:fs"
import { mkdir, readdir, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import process from "node:process"
import { approvePlan, startPlanAuthor } from "../src/author.ts"
import { compareCodeUnits } from "../src/compare.ts"
import { parseFactoryConfig } from "../src/config.ts"
import { draftsDir } from "../src/drafts.ts"
import { runFactory } from "../src/factory.ts"
import { noop } from "../src/noop.ts"
import { loadPlan } from "../src/plan.ts"
import type { SessionApi } from "../src/sessions.ts"
import type { Plan } from "../src/types.ts"

const missingPlanFilesPattern = /missing|not found/u

let dir = ""

afterEach(async () => {
  if (dir) {
    await rm(dir, { recursive: true, force: true })
  }
  dir = ""
})

async function plainDir(): Promise<string> {
  dir = join(tmpdir(), `makina-refusal-${crypto.randomUUID()}`)
  await mkdir(join(dir, "docs", "plans", "0001-x", "tasks"), {
    recursive: true,
  })
  return dir
}

/** Every entry below `root`, relative and sorted, so a refusal's side effects show as a diff. */
async function treeSnapshot(root: string): Promise<string[]> {
  return (await readdir(root, { recursive: true })).sort(compareCodeUnits)
}

/** Run `body` with plan drafts staged under `base`, restoring the setting and removing `base` after. */
async function withDraftsBase(base: string, body: (base: string) => Promise<void>): Promise<void> {
  const previous = process.env.MAKINA_DRAFTS_DIR
  process.env.MAKINA_DRAFTS_DIR = base
  try {
    await body(base)
  } finally {
    if (previous === undefined) delete process.env.MAKINA_DRAFTS_DIR
    else process.env.MAKINA_DRAFTS_DIR = previous
    await rm(base, { recursive: true, force: true })
  }
}

/** An api that records every touch — a refusal must not reach it. */
function guardApi(): SessionApi & { touched: string[] } {
  const touched: string[] = []
  const fail = (method: string) => {
    touched.push(method)
    throw new Error(`session api was touched in a non-repo: ${method}`)
  }
  const api: SessionApi & { touched: string[] } = {
    touched,
    create: async () => fail("create"),
    get: async () => fail("get"),
    remove: async () => fail("remove"),
    prompt: async () => fail("prompt"),
    wait: async () => fail("wait"),
    context: async () => fail("context"),
  }
  return api
}

/** A task-free plan rooted at `root`; refusal must happen before its contents matter. */
function emptyPlan(root: string): Plan {
  return {
    dir: root,
    relPath: "docs/plans/0001-x",
    slug: "0001-x",
    dependsOn: [],
    status: "todo",
    scope: "",
    architecture: "",
    tasks: [],
  }
}

describe("non-repository refusals", () => {
  test("runFactory refuses a non-repository root before touching anything", async () => {
    const root = await plainDir()
    const api = guardApi()
    const report = await runFactory({
      api,
      root,
      plan: emptyPlan(root),
      config: parseFactoryConfig(""),
      invokingSessionID: "parent",
      log: noop,
    })
    expect(report).toStartWith(`refused: ${root} is not a git repository`)
    expect(report).toContain("git repositories only")
    expect(api.touched).toEqual([])
  })

  test("startPlanAuthor refuses before prompting the invoking session", async () => {
    const root = await plainDir()
    const api = guardApi()
    await expect(
      startPlanAuthor({
        api,
        root,
        invokingSessionID: "parent",
        objective: "do a thing",
      }),
    ).rejects.toThrow(`refused: ${root} is not a git repository`)
    expect(api.touched).toEqual([])
  })

  test("legacy approvePlan refuses before touching drafts or the directory", async () => {
    const root = await plainDir()
    await withDraftsBase(`${root}-drafts`, async (draftsBase) => {
      const before = await treeSnapshot(root)
      await expect(approvePlan({ root, arg: "", log: noop })).rejects.toThrow(
        `refused: ${root} is not a git repository`,
      )
      expect(await treeSnapshot(root)).toEqual(before)
      expect(existsSync(draftsDir(root))).toBe(false)
      expect(existsSync(draftsBase)).toBe(false)
    })
  })

  test("loadPlan does not refuse a non-repository root and reports the missing plan files", async () => {
    const root = await plainDir()
    // Plan loading is pure file access: outside Git it fails only on the incomplete plan directory.
    await expect(loadPlan(join(root, "docs", "plans", "0001-x"))).rejects.toThrow(
      missingPlanFilesPattern,
    )
  })
})

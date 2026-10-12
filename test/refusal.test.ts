/**
 * Refusals outside a git repository: every entry point must fail fast with a
 * clear message, before any session turn is submitted (no model spend) and
 * before any raw git error escapes.
 */
import { afterEach, describe, expect, test } from "bun:test"
import { mkdir, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { approvePlan, startPlanAuthor } from "../src/author.ts"
import { parseFactoryConfig } from "../src/config.ts"
import { runFactory } from "../src/factory.ts"
import { noop } from "../src/noop.ts"
import { loadPlan } from "../src/plan.ts"
import type { SessionApi } from "../src/sessions.ts"

const regexPattern1 = /missing|not found/u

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

describe("non-repository refusals", () => {
  test("/makina-implement refuses before touching anything", async () => {
    const root = await plainDir()
    const config = parseFactoryConfig("")
    const report = await runFactory({
      api: guardApi(),
      root,
      plan: {
        dir: root,
        relPath: "docs/plans/0001-x",
        slug: "0001-x",
        dependsOn: [],
        status: "todo",
        scope: "",
        architecture: "",
        tasks: [],
      },
      config,
      invokingSessionID: "parent",
      log: noop,
    })
    expect(report).toStartWith(`refused: ${root} is not a git repository`)
    expect(report).toContain("git repositories only")
  })

  test("/makina-plan refuses before prompting the invoking session", async () => {
    const root = await plainDir()
    const api = guardApi()
    await expect(
      startPlanAuthor({
        api,
        root,
        invokingSessionID: "parent",
        objective: "do a thing",
        log: noop,
      }),
    ).rejects.toThrow(`refused: ${root} is not a git repository`)
    expect(api.touched).toEqual([])
  })

  test("/makina-plan-approve refuses before touching drafts or the directory", async () => {
    const root = await plainDir()
    await expect(approvePlan({ root, arg: "", log: noop })).rejects.toThrow(
      `refused: ${root} is not a git repository`,
    )
  })

  test("plan loading still works for reading, and a plan dir in a non-repo is inert for the factory", async () => {
    const root = await plainDir()
    // validatePlan-level loading is pure file access; it does not refuse.
    await expect(loadPlan(join(root, "docs", "plans", "0001-x"))).rejects.toThrow(regexPattern1)
  })
})

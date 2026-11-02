import { describe, expect, test } from "bun:test"
import { mkdir, realpath, symlink } from "node:fs/promises"
import { join } from "node:path"
import {
  canonicalCheckoutChild,
  inPathTree,
  PLAN_DOCUMENTS,
  PLAN_ROLLUP_RECORD,
  PLAN_STATUS_DOCUMENT,
  planAuthorizationPath,
  planAuthorizationRelPath,
  planDocOrder,
  planRecordRelPath,
  planStatusPath,
  relativeInside,
  requirePublishedPlan,
  rollupPath,
  TASK_PACKETS_DIRECTORY,
  taskPacketName,
  taskPacketRelPath,
} from "../src/planPaths.ts"
import { scratchDirectories } from "./execution.ts"

const scratchBase = scratchDirectories("makina-plan-paths-")

/** A scratch directory holding a `repo` checkout and an `outside` sibling. */
async function scratch(): Promise<{ repo: string; outside: string }> {
  const base = await scratchBase()
  const repo = join(base, "repo")
  const outside = join(base, "outside")
  await mkdir(join(repo, "docs", "plans", "0001-a"), { recursive: true })
  await mkdir(join(repo, "..dotted"), { recursive: true })
  await mkdir(outside, { recursive: true })
  return { repo, outside }
}

test("a nested directory is a child with a slash-joined relative path", async () => {
  const { repo } = await scratch()
  const child = await canonicalCheckoutChild(repo, join(repo, "docs", "plans", "0001-a"))
  expect(child?.rel).toBe("docs/plans/0001-a")
  expect(child?.canonicalPath.endsWith(join("repo", "docs", "plans", "0001-a"))).toBe(true)
})

test("a name that merely starts with two dots is still inside the checkout", async () => {
  const { repo } = await scratch()
  expect((await canonicalCheckoutChild(repo, join(repo, "..dotted")))?.rel).toBe("..dotted")
})

test("the checkout itself, its parent and a sibling are not children", async () => {
  const { repo, outside } = await scratch()
  expect(await canonicalCheckoutChild(repo, repo)).toBeUndefined()
  expect(await canonicalCheckoutChild(repo, join(repo, ".."))).toBeUndefined()
  expect(await canonicalCheckoutChild(repo, outside)).toBeUndefined()
})

test("relativeInside admits only lexical children, including names starting with two dots", () => {
  expect(relativeInside("/repo", join("/repo", "a", "b"))).toBe(join("a", "b"))
  expect(relativeInside("/repo", "/repo/..x")).toBe("..x")
  expect(relativeInside("/repo", "/repo")).toBeUndefined()
  expect(relativeInside("/repo", "/repo/..")).toBeUndefined()
  expect(relativeInside("/repo", "/elsewhere")).toBeUndefined()
})

test("a symlink is judged by its target, not by where the link sits", async () => {
  const { repo, outside } = await scratch()
  await symlink(outside, join(repo, "escape"))
  expect(await canonicalCheckoutChild(repo, join(repo, "escape"))).toBeUndefined()
  await symlink(join(repo, "docs"), join(outside, "back"))
  expect((await canonicalCheckoutChild(repo, join(outside, "back")))?.rel).toBe("docs")
})

test("a missing path cannot be canonicalized", async () => {
  const { repo } = await scratch()
  await expect(canonicalCheckoutChild(repo, join(repo, "missing"))).rejects.toThrow("ENOENT")
})

test("every plan record requires its three documents in canonical review order", () => {
  expect(PLAN_DOCUMENTS).toEqual(["PLAN.md", "ARCHITECTURE.md", "STATUS.md"])
})

test("task packets live as Markdown files directly under the plan's tasks directory", () => {
  expect(TASK_PACKETS_DIRECTORY).toBe("tasks")
  expect(taskPacketName("0101-add-proof")).toBe("0101-add-proof.md")
  expect(taskPacketRelPath("0101-add-proof")).toBe("tasks/0101-add-proof.md")
})

test("the plan status record, roll-up board and authorization record share one spelling each", () => {
  expect(PLAN_STATUS_DOCUMENT).toBe("STATUS.md")
  expect(PLAN_DOCUMENTS).toContain(PLAN_STATUS_DOCUMENT)
  expect(PLAN_ROLLUP_RECORD).toBe("docs/plans/STATUS.md")
  expect(planStatusPath(join("repo", "docs", "plans", "0001-a"))).toBe(
    join("repo", "docs", "plans", "0001-a", "STATUS.md"),
  )
  expect(rollupPath("repo")).toBe(join("repo", "docs", "plans", "STATUS.md"))
  expect(planAuthorizationRelPath("docs/plans/0001-a")).toBe("docs/plans/0001-a/AUTHORIZATION.md")
  expect(planAuthorizationPath("repo", "docs/plans/0001-a")).toBe(
    join("repo", "docs", "plans", "0001-a", "AUTHORIZATION.md"),
  )
})

test("a plan record's relative path is its canonical child path, and an outside plan is refused", async () => {
  const { repo, outside } = await scratch()
  const dir = join(repo, "docs", "plans", "0001-a")
  expect(await planRecordRelPath(repo, { dir })).toBe("docs/plans/0001-a")
  await symlink(dir, join(outside, "linked"))
  expect(await planRecordRelPath(repo, { dir: join(outside, "linked") })).toBe("docs/plans/0001-a")
  await expect(planRecordRelPath(repo, { dir: repo })).rejects.toThrow(
    `plan record must be inside the checkout: ${repo}`,
  )
  await expect(planRecordRelPath(repo, { dir: outside })).rejects.toThrow(
    `plan record must be inside the checkout: ${outside}`,
  )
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

  test("planDocOrder ranks by the exact relative path, not a nested basename or tasks dir", () => {
    expect(
      planDocOrder([
        "execution/fixtures/PLAN.md",
        "notes/tasks/x.md",
        "tasks/nested/y.md",
        "tasks/0101-a.md",
        "STATUS.md",
        "PLAN.md",
        "ARCHITECTURE.md",
      ]),
    ).toEqual([
      "PLAN.md",
      "ARCHITECTURE.md",
      "STATUS.md",
      "tasks/0101-a.md",
      "execution/fixtures/PLAN.md",
      "notes/tasks/x.md",
      "tasks/nested/y.md",
    ])
  })
})

test("inPathTree matches the root and paths beneath it by whole segments only", () => {
  const root = "docs/plans/a"
  expect(inPathTree(root, root)).toBe(true)
  expect(inPathTree(`${root}/STATUS.md`, root)).toBe(true)
  expect(inPathTree(`${root}/tasks/one.md`, root)).toBe(true)
  expect(inPathTree("docs/plans/a-b/STATUS.md", root)).toBe(false)
  expect(inPathTree("docs/plans/ab", root)).toBe(false)
  expect(inPathTree("docs/plans", root)).toBe(false)
  expect(inPathTree("/", "/")).toBe(true)
  expect(inPathTree("/etc/hosts", "/")).toBe(true)
  expect(inPathTree("/etc", "/etc/")).toBe(false)
  expect(inPathTree("/etc/hosts", "/etc/")).toBe(true)
})

test("only the canonical published plan directory is admitted, naming the refused purpose", async () => {
  const { repo, outside } = await scratch()
  const published = await realpath(join(repo, "docs", "plans", "0001-a"))
  await expect(requirePublishedPlan(repo, published, "recovery")).resolves.toBeUndefined()
  const unpublished = join(await realpath(outside), "0001-a")
  await mkdir(unpublished)
  await expect(requirePublishedPlan(repo, unpublished, "recovery")).rejects.toThrow(
    "refused: recovery requires the published plan under docs/plans",
  )
  const misnamed = join(await realpath(repo), "..dotted")
  await expect(requirePublishedPlan(repo, misnamed, "implementation")).rejects.toThrow(
    "refused: implementation requires the published plan under docs/plans",
  )
})

test("a published plan entry that cannot be resolved rejects instead of being refused as unpublished", async () => {
  const { repo } = await scratch()
  const plans = join(await realpath(repo), "docs", "plans")
  await symlink(join(plans, "loop-target"), join(plans, "0003-loop"))
  await symlink(join(plans, "0003-loop"), join(plans, "loop-target"))
  await expect(
    requirePublishedPlan(repo, join(plans, "0003-loop"), "recovery"),
  ).rejects.toMatchObject({ code: "ELOOP" })
})

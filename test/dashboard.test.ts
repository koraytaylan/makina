import { afterEach, describe, expect, test } from "bun:test"
import { mkdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import process from "node:process"
import { requestStop } from "../src/checkpoint.ts"
import { loadDashboardPlans } from "../src/dashboard.ts"
import { repoKey } from "../src/drafts.ts"

let root = ""
let draftsBase = ""
const oldDraftsDir = process.env.MAKINA_DRAFTS_DIR

afterEach(async () => {
  if (root) {
    await rm(root, { recursive: true, force: true })
  }
  if (draftsBase) {
    await rm(draftsBase, { recursive: true, force: true })
  }
  root = ""
  draftsBase = ""
  if (oldDraftsDir === undefined) {
    delete process.env.MAKINA_DRAFTS_DIR
  } else {
    process.env.MAKINA_DRAFTS_DIR = oldDraftsDir
  }
})

async function writeDashboardFixtures(
  published: string,
  staged: string,
  rootPath: string,
): Promise<void> {
  await mkdir(join(published, "tasks"), { recursive: true })
  await mkdir(join(staged, "tasks"), { recursive: true })
  await mkdir(join(rootPath, ".makina", "factory", "0001-add-widget"), { recursive: true })
  await writeFile(
    join(published, "STATUS.md"),
    "# Plan 0001 — Add widget\n- **Status:** In progress.\n- **Progress:** 1/2 tasks.\n- **Outcome:** Pending.\n",
  )
  await writeFile(join(published, "PLAN.md"), "# Plan\nBuild the widget.\n")
  await writeFile(
    join(published, "tasks", "0101-widget.md"),
    "---\nid: widget\ntitle: Build widget\nstatus: in_progress\n---\n",
  )
  await writeFile(join(staged, "STATUS.md"), "# Plan 0011 — New widget\n")
  await writeFile(
    join(staged, "tasks", "0101-new.md"),
    "---\nid: new-widget\ntitle: Draft widget\nstatus: planned\n---\n",
  )
  await writeFile(
    join(rootPath, ".makina", "factory", "0001-add-widget", "state.json"),
    JSON.stringify({
      slug: "0001-add-widget",
      planDir: "docs/plans/0001-add-widget",
      baseBranch: "main",
      base: "abc",
      planBranch: "plan/0001-add-widget",
      integrationWorktree: join(rootPath, "wt"),
      startedAt: 0,
      updatedAt: 0,
      phase: "running",
      invokingSessionID: "run-session",
      tasks: {
        widget: {
          stage: "develop",
          transientRetries: 0,
          gateAttempts: 0,
          reviewAttempts: 0,
          mergeAttempts: 0,
          worktree: "",
          branch: "",
        },
      },
    }),
  )
  await writeFile(join(rootPath, ".makina", "factory", "0001-add-widget", "run.lock"), "active\n")
}

test("lists published and staged plans with task and execution status", async () => {
  root = join(tmpdir(), `makina-dashboard-${crypto.randomUUID()}`)
  draftsBase = join(tmpdir(), `makina-dashboard-drafts-${crypto.randomUUID()}`)
  process.env.MAKINA_DRAFTS_DIR = draftsBase
  const published = join(root, "docs", "plans", "0001-add-widget")
  const staged = join(draftsBase, repoKey(root), "0011-new-widget")
  await writeDashboardFixtures(published, staged, root)

  const plans = await loadDashboardPlans(root, (sessionId) => sessionId === "run-session")
  expect(plans.map((plan) => plan.slug)).toEqual(["0011-new-widget", "0001-add-widget"])
  expect(plans[0]?.staged).toBe(true)
  expect(plans[0]?.tasks).toEqual([{ id: "new-widget", title: "Draft widget", status: "todo" }])
  expect(plans[1]).toMatchObject({
    title: "Add widget",
    status: "In progress",
    progress: "1/2 tasks",
    scope: "# Plan\nBuild the widget.\n",
    execution: "running",
    tasks: [
      {
        id: "widget",
        title: "Build widget",
        status: "in_progress",
        stage: "develop",
      },
    ],
    files: [
      { path: "PLAN.md", content: "# Plan\nBuild the widget.\n" },
      {
        path: "STATUS.md",
        content:
          "# Plan 0001 — Add widget\n- **Status:** In progress.\n- **Progress:** 1/2 tasks.\n- **Outcome:** Pending.\n",
      },
      {
        path: "tasks/0101-widget.md",
        content: "---\nid: widget\ntitle: Build widget\nstatus: in_progress\n---\n",
      },
    ],
  })
})

test("requests a safe stop only when a run lock exists", async () => {
  root = join(tmpdir(), `makina-dashboard-stop-${crypto.randomUUID()}`)
  await expect(requestStop(root, "0001-plan")).rejects.toThrow("no active Makina run")
  const runDir = join(root, ".makina", "factory", "0001-plan")
  await mkdir(runDir, { recursive: true })
  await writeFile(join(runDir, "run.lock"), "active\n")
  await requestStop(root, "0001-plan")
  expect(await Bun.file(join(runDir, "stop.requested")).exists()).toBe(true)
})

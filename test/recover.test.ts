import { afterEach, expect, test } from "bun:test"
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Context as PluginContext } from "@opencode/plugin/promise/plugin"
import { acquireLock, loadCheckpoint, saveCheckpoint, slugDir } from "../src/checkpoint.ts"
import { gitOk, revParse } from "../src/git.ts"
import { loadPlan } from "../src/plan.ts"
import { setupMakina } from "../src/plugin.ts"
import { recoverFactoryRun } from "../src/recover.ts"
import { repairRunPlanRecord } from "../src/repair.ts"
import type { Checkpoint } from "../src/types.ts"
import { withPluginHooks } from "./pluginHooks.ts"

const SLUG = "0004-recovery"
const REL = `docs/plans/${SLUG}`
const roots: string[] = []
interface RepairTool {
  name: string
  execute: (input: unknown, execution: { sessionID: string }) => Promise<{ content: string }>
}
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

const packet = (id: string) => `---
id: ${id}
title: Add ${id}
workstream: "0001"
kind: task
depends_on: []
gated: false
touches: [src/${id}.ts]
status: todo
merged_as: ""
---
# Add ${id}

**Steps:**
1. Create src/${id}.ts exporting ${id}.

- **Done when:** src/${id}.ts exports ${id}. [INV-1]
`

async function commit(root: string): Promise<string> {
  await gitOk(root, ["add", "--", "."])
  await gitOk(root, ["commit", "-qm", "chore: fixture"])
  return revParse(root, "HEAD")
}

async function seed() {
  const root = await mkdtemp(join(tmpdir(), "makina-recovery-"))
  roots.push(root)
  await mkdir(join(root, REL, "tasks"), { recursive: true })
  await writeFile(join(root, ".gitignore"), "/.makina/factory/\n")
  await writeFile(join(root, REL, "SCOPE.md"), "# Approved scope\n")
  await writeFile(join(root, REL, "STATUS.md"), "# Status\n")
  await writeFile(
    join(root, REL, "ARCHITECTURE.md"),
    "# Architecture\n\n## Invariants\n\n| id | invariant | guards | enforced at |\n|---|---|---|---|\n| INV-1 | Exports exist | exports | src/a.ts |\n\n## State\n\nNone — nothing.\n\n## Untrusted inputs\n\nNone — nothing.\n",
  )
  await writeFile(join(root, REL, "tasks/0101-a.md"), packet("a"))
  await writeFile(join(root, REL, "tasks/0102-b.md"), packet("b"))
  await gitOk(root, ["init", "-q", "-b", "develop"])
  await gitOk(root, ["config", "user.email", "test@example.invalid"])
  await gitOk(root, ["config", "user.name", "test"])
  const base = await commit(root)
  return { root, base }
}

async function fixture() {
  const { root, base } = await seed()
  const path = join(slugDir(root, SLUG), "wt", "plan")
  const taskPath = join(slugDir(root, SLUG), "wt", "b")
  const branch = `plan/${SLUG}`
  const taskBranch = `makina/${SLUG}/b`
  await gitOk(root, ["worktree", "add", "-b", branch, path])
  await gitOk(root, ["worktree", "add", "-b", taskBranch, taskPath])
  await writeFile(join(path, REL, "STATUS.md"), "# Old run notes\n")
  const oldHead = await commit(path)
  await writeFile(join(root, REL, "PLAN.md"), "# Published execution manifest\n")
  await writeFile(
    join(root, REL, "tasks/0101-a.md"),
    packet("a")
      .replace("status: todo", "status: done")
      .replace('merged_as: ""', `merged_as: "${base}"`),
  )
  const published = await commit(root)
  const checkpoint: Checkpoint = {
    slug: SLUG,
    planDir: REL,
    baseBranch: "develop",
    base,
    phase: "failed",
    planBranch: branch,
    integrationWorktree: path,
    startedAt: Date.now(),
    updatedAt: Date.now(),
    tasks: {
      a: {
        stage: "done",
        landingOid: base,
        worktree: "",
        branch: "",
        transientRetries: 0,
        gateAttempts: 0,
        reviewAttempts: 0,
        mergeAttempts: 0,
      },
      b: {
        stage: "failed",
        worktree: taskPath,
        branch: taskBranch,
        transientRetries: 0,
        gateAttempts: 0,
        reviewAttempts: 0,
        mergeAttempts: 0,
      },
    },
  }
  await saveCheckpoint(root, checkpoint)
  return { root, path, taskPath, checkpoint, published, oldHead }
}

test("recovers a legacy saved run, preserves history and progress, and survives normal factory record repair", async () => {
  const h = await fixture()
  expect(await recoverFactoryRun(h.root, "4")).toContain("implementation was not started")
  const saved = (await loadCheckpoint(h.root, SLUG))!
  expect(saved.base).toBe(h.published)
  expect(saved.tasks).toEqual(h.checkpoint.tasks)
  expect(saved.phase).toBe("failed")
  expect(await revParse(h.root, "HEAD")).toBe(h.published)
  await gitOk(h.path, ["merge-base", "--is-ancestor", h.oldHead, "HEAD"])
  await gitOk(h.path, ["merge-base", "--is-ancestor", h.published, "HEAD"])
  expect(await revParse(h.path, "HEAD^{tree}")).toBe(await revParse(h.root, "HEAD^{tree}"))
  expect(await revParse(h.taskPath, "HEAD^{tree}")).toBe(await revParse(h.root, "HEAD^{tree}"))
  const plan = await loadPlan(join(h.path, REL))
  plan.relPath = REL
  expect(plan.tasks.find((task) => task.id === "b")?.status).toBe("todo")
  expect(await repairRunPlanRecord(h.path, plan, saved)).toEqual({ changes: [] })
  const backup = (await readdir(slugDir(h.root, SLUG))).find((name) =>
    name.startsWith("recovery-"),
  )!
  expect(
    JSON.parse(await readFile(join(slugDir(h.root, SLUG), backup), "utf8")).checkpoint,
  ).toEqual(h.checkpoint)
  expect(await recoverFactoryRun(h.root, "4")).toContain("already current")
})

test("recovery preserves unlanded implementation while refreshing records and allowing an idempotent resume", async () => {
  const h = await fixture()
  await writeFile(join(h.taskPath, "implementation.ts"), "export const preserved = true\n")
  const implementation = await commit(h.taskPath)
  await recoverFactoryRun(h.root, "4")
  expect(await readFile(join(h.taskPath, "implementation.ts"), "utf8")).toBe(
    "export const preserved = true\n",
  )
  expect(await readFile(join(h.taskPath, REL, "PLAN.md"), "utf8")).toBe(
    "# Published execution manifest\n",
  )
  await gitOk(h.taskPath, ["merge-base", "--is-ancestor", implementation, "HEAD"])
  await gitOk(h.taskPath, ["merge-base", "--is-ancestor", h.published, "HEAD"])
  expect((await loadCheckpoint(h.root, SLUG))?.tasks).toEqual(h.checkpoint.tasks)
  expect(await revParse(h.root, "HEAD")).toBe(h.published)
  const head = await revParse(h.taskPath, "HEAD")
  expect(await recoverFactoryRun(h.root, "4")).toContain("already current")
  expect(await revParse(h.taskPath, "HEAD")).toBe(head)
})

test("recovery incorporates unrelated base changes and preserves unrelated user edits", async () => {
  const h = await fixture()
  await writeFile(join(h.root, "base.ts"), "export const base = true\n")
  const published = await commit(h.root)
  await writeFile(join(h.root, "base.ts"), "user work\n")
  await writeFile(join(h.root, "user.txt"), "unstaged\n")
  const before = await gitOk(h.root, ["status", "--porcelain"])
  await recoverFactoryRun(h.root, "4")
  expect(await readFile(join(h.taskPath, "base.ts"), "utf8")).toBe("export const base = true\n")
  expect(await readFile(join(h.root, "base.ts"), "utf8")).toBe("user work\n")
  expect(await gitOk(h.root, ["status", "--porcelain"])).toBe(before)
  expect((await loadCheckpoint(h.root, SLUG))?.base).toBe(published)
})

test.each(["base", "plan", "task", "conflict", "completion", "ownership", "active"])(
  "refuses unsafe %s recovery before changing any checkout or checkpoint",
  async (kind) => {
    const h = await fixture()
    if (kind === "base") await writeFile(join(h.root, REL, "STATUS.md"), "user work\n")
    if (kind === "plan") await writeFile(join(h.path, "user.txt"), "keep\n")
    if (kind === "task") await writeFile(join(h.taskPath, "user.txt"), "keep\n")
    if (kind === "conflict") {
      await writeFile(join(h.taskPath, "implementation.ts"), "keep\n")
      await commit(h.taskPath)
      await writeFile(join(h.root, "implementation.ts"), "different\n")
      await commit(h.root)
    }
    if (kind === "completion") h.checkpoint.tasks.a!.landingOid = "not-a-commit"
    if (kind === "ownership") h.checkpoint.integrationWorktree = h.root
    if (kind === "active") h.checkpoint.phase = "running"
    await saveCheckpoint(h.root, h.checkpoint)
    const before = await readFile(join(slugDir(h.root, SLUG), "state.json"), "utf8")
    const head = await revParse(h.path, "HEAD")
    const taskHead = await revParse(h.taskPath, "HEAD")
    await expect(recoverFactoryRun(h.root, "4")).rejects.toThrow()
    expect(await readFile(join(slugDir(h.root, SLUG), "state.json"), "utf8")).toBe(before)
    expect(await revParse(h.path, "HEAD")).toBe(head)
    expect(await revParse(h.taskPath, "HEAD")).toBe(taskHead)
  },
)

test("a live run lock prevents recovery", async () => {
  const h = await fixture()
  const release = await acquireLock(h.root, SLUG)
  try {
    await expect(recoverFactoryRun(h.root, "4")).rejects.toThrow("appears active")
  } finally {
    await release()
  }
})

test("interrupted recovery resumes from its backed-up checkpoint without rewriting recovered commits", async () => {
  const h = await fixture()
  await recoverFactoryRun(h.root, "4")
  const head = await revParse(h.path, "HEAD")
  await saveCheckpoint(h.root, h.checkpoint)
  await recoverFactoryRun(h.root, "4")
  expect(await revParse(h.path, "HEAD")).toBe(head)
  expect((await loadCheckpoint(h.root, SLUG))?.base).toBe(h.published)
})

test("a clean checkout with an unresolved Git operation is not mutated", async () => {
  const h = await fixture()
  const marker = (await gitOk(h.taskPath, ["rev-parse", "--git-path", "CHERRY_PICK_HEAD"])).trim()
  await writeFile(marker, `${h.oldHead}\n`)
  await expect(recoverFactoryRun(h.root, "4")).rejects.toThrow("unresolved Git operation")
  expect((await loadCheckpoint(h.root, SLUG))?.base).toBe(h.checkpoint.base)
  expect(await revParse(h.path, "HEAD")).toBe(h.oldHead)
})

test("the repair tool recovers the invoking session repository and returns explicit failures", async () => {
  const h = await fixture()
  const tools = new Map<string, RepairTool>()
  const context = {
    session: { get: () => Promise.resolve({ location: { directory: h.root } }) },
    tool: {
      transform: async (callback: (editor: unknown) => void) =>
        callback({
          namespace: () => undefined,
          add: (definition: RepairTool) => tools.set(definition.name, definition),
        }),
    },
    command: {
      transform: async (callback: (editor: unknown) => void) => callback({ add: () => undefined }),
    },
  } as unknown as PluginContext
  await setupMakina(withPluginHooks(context).context)
  const tool = tools.get("repair")
  if (!tool) throw new Error("repair tool not registered")
  const execution = { sessionID: "invoking-session" }
  expect(JSON.parse((await tool.execute({ plan: "4" }, execution)).content)).toMatchObject({
    ok: true,
  })
  expect((await loadCheckpoint(h.root, SLUG))?.base).toBe(h.published)
  expect(JSON.parse((await tool.execute({}, execution)).content)).toMatchObject({
    ok: false,
    error: "plan is required",
  })
  expect(JSON.parse((await tool.execute({ plan: "missing" }, execution)).content)).toMatchObject({
    ok: false,
  })
})

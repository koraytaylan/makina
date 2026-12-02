import { afterEach, expect, test } from "bun:test"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { fixtureScratchRoot } from "@makina/core/execution.ts"
import { SESSION_ID_FIELD } from "@makina/core/externalKeys.ts"
import { gitOk } from "@makina/core/git.ts"
import { commitAll } from "@makina/core/gitTree.ts"
import { initTestRepository, scratchDirectories } from "@makina/core/test/execution.ts"
import { setupMakina } from "../src/plugin.ts"
import { pluginRegistry, withPluginHooks } from "./pluginHooks.ts"

const scratch = scratchDirectories("makina-plugin-validate-")

let root = ""
/** Unload hook of the plugin instance the latest {@link fixture} set up. */
let dispose: (() => Promise<void>) | undefined

afterEach(async () => {
  await dispose?.()
  dispose = undefined
  if (root) {
    await rm(root, { recursive: true, force: true })
  }
})

interface Tool {
  name: string
  execute: (input: unknown, execution?: unknown) => Promise<{ content: string }>
}

/** Session locations by id; an unknown session has no location metadata. */
let sessionLocations: Record<string, string> = {}
/** Host session lookups issued since the fixture was created. */
let locationLookups = 0

async function fixture(): Promise<Tool> {
  await mkdir(fixtureScratchRoot(), { recursive: true })
  root = await mkdtemp(join(fixtureScratchRoot(), "makina-plugin-validate-"))
  await initTestRepository(root)
  sessionLocations = {}
  locationLookups = 0
  const { context, tools } = pluginRegistry<Tool>({
    session: {
      get: (input: { [SESSION_ID_FIELD]: string }) => {
        locationLookups += 1
        const directory = sessionLocations[input.sessionID]
        let choice: Partial<{ location: { directory: string } }>
        if (directory) {
          choice = { location: { directory } }
        } else {
          choice = {}
        }
        return Promise.resolve(choice)
      },
    },
  })
  dispose = await setupMakina(withPluginHooks(context).context)
  const tool = tools.get("validate_plan")
  if (!tool) {
    throw new Error("validate_plan tool was not registered")
  }
  return tool
}

const ARCHITECTURE = `# Architecture

## Invariants

| id | invariant | guards | enforced at |
|---|---|---|---|
| INV-1 | it works | git diff | tests |

## State

None — none.

## Untrusted inputs

None — none.

## Feasibility

| task | constraints and sources | compatibility witness | preflight check |
|---|---|---|---|
| a | Task packet | git diff | baseline |
`

const TASK = `---
id: a
title: "A"
workstream: "0100"
kind: task
depends_on: []
gated: false
touches:
  - src/a.ts
status: todo
merged_as: ""
checks: [{"name":"focused","command":"git diff --check","scope":"task"}]
---
# A

**Steps:**
1. Do it.

- **Done when:** \`git diff --check\` passes [INV-1]
`

test("validate_plan reports every missing baseline execution source", async () => {
  const tool = await fixture()
  const planDir = join(root, "docs", "plans", "0001-baseline")
  await mkdir(join(planDir, "tasks"), { recursive: true })
  await writeFile(join(planDir, "STATUS.md"), "---\nstatus: todo\n---\n")
  await writeFile(join(planDir, "ARCHITECTURE.md"), ARCHITECTURE)
  await writeFile(join(planDir, "tasks", "0101-a.md"), TASK)
  await writeFile(
    join(planDir, "PLAN.md"),
    `---
toolchains: [git]
objective: "Do a thing"
depends_on: []
status: todo
preflight_checks: [{"name":"baseline","command":"git diff --check","scope":"integration"}]
checks: [{"name":"integration","command":"git diff --check","scope":"integration"}]
execution_checks: ${JSON.stringify([
      {
        name: "route",
        tasks: ["a"],
        role: "developer",
        operations: ["edit"],
        command: "git diff --check",
        constraints: [
          {
            task: "a",
            name: "baseline",
            sources: [
              "docs/plans/0001-baseline/tasks/0101-a.md",
              "docs/plans/0001-baseline/execution/pending.ts",
              "docs/plans/0001-baseline/fixtures/future.ts",
              "docs/plans/0001-baseline/fixtures/second-future.ts",
            ],
            checks: [{ name: "proof", command: "git diff --check", scope: "task" }],
          },
        ],
      },
    ])}
---
# Plan
`,
  )
  await commitAll(root, "chore: plan fixture")
  await mkdir(join(planDir, "execution"), { recursive: true })
  await writeFile(join(planDir, "execution", "pending.ts"), "export {}\n")
  sessionLocations["plan-author"] = root
  const result = JSON.parse(
    (await tool.execute({ path: planDir, root }, execution("plan-author"))).content,
  ) as {
    ok: boolean
    readiness: { ok: boolean; issues: string[] }
  }
  expect(result.ok).toBe(true)
  expect(result.readiness.ok).toBe(false)
  expect(result.readiness.issues.join("\n")).toContain("future.ts")
  expect(result.readiness.issues.join("\n")).toContain("second-future.ts")
  expect(result.readiness.issues.join("\n")).not.toContain("0101-a.md")
  expect(result.readiness.issues.join("\n")).not.toContain("pending.ts")
})

test("validate_plan reports the execution refusals repair acceptance would apply", async () => {
  const tool = await fixture()
  const planDir = join(root, "docs", "plans", "0001-baseline")
  await mkdir(join(planDir, "tasks"), { recursive: true })
  await writeFile(join(planDir, "STATUS.md"), "---\nstatus: todo\n---\n")
  await writeFile(join(planDir, "ARCHITECTURE.md"), ARCHITECTURE)
  await writeFile(join(planDir, "tasks", "0101-a.md"), TASK)
  await writeFile(
    join(planDir, "PLAN.md"),
    `---
toolchains: [git]
objective: "Do a thing"
depends_on: []
status: todo
checks: [{"name":"integration","command":"git diff --check","scope":"integration"}]
execution_checks: ${JSON.stringify([
      {
        name: "route",
        tasks: ["a"],
        role: "developer",
        operations: ["edit"],
        command: "git diff --check",
      },
      {
        name: "integration-route",
        tasks: ["$integration"],
        role: "architect",
        operations: ["shell"],
        command: "git diff --check",
      },
    ])}
---
# Plan
`,
  )
  await commitAll(root, "chore: plan fixture")
  sessionLocations["plan-author"] = root
  const result = JSON.parse(
    (await tool.execute({ path: planDir, root }, execution("plan-author"))).content,
  ) as {
    ok: boolean
    readiness: { ok: boolean; issues: string[] }
  }
  expect(result.ok).toBe(true)
  expect(result.readiness.ok).toBe(false)
  expect(result.readiness.issues.join("\n")).toContain("cannot claim copy/shell operations")
})

/** Write a minimal structurally valid plan whose only witness source is its own task packet. */
async function writePlan(checkout: string, slug: string): Promise<void> {
  const planDir = join(checkout, "docs", "plans", slug)
  await mkdir(join(planDir, "tasks"), { recursive: true })
  await writeFile(join(planDir, "STATUS.md"), "---\nstatus: todo\n---\n")
  await writeFile(join(planDir, "ARCHITECTURE.md"), ARCHITECTURE)
  await writeFile(join(planDir, "tasks", "0101-a.md"), TASK)
  await writeFile(
    join(planDir, "PLAN.md"),
    `---
toolchains: [git]
objective: "Do a thing"
depends_on: []
status: todo
preflight_checks: [{"name":"baseline","command":"git diff --check","scope":"integration"}]
checks: [{"name":"integration","command":"git diff --check","scope":"integration"}]
execution_checks: ${JSON.stringify([
      {
        name: "route",
        tasks: ["a"],
        role: "developer",
        operations: ["edit"],
        command: "git diff --check",
        constraints: [
          {
            task: "a",
            name: "baseline",
            sources: [`docs/plans/${slug}/tasks/0101-a.md`],
            checks: [{ name: "proof", command: "git diff --check", scope: "task" }],
          },
        ],
      },
    ])}
---
# Plan
`,
  )
}

const execution = (sessionId: string) => ({
  [SESSION_ID_FIELD]: sessionId,
  signal: new AbortController().signal,
})

test("validate_plan resolves a relative path in the invoking session's checkout, not the server cwd", async () => {
  const tool = await fixture()
  const worktree = await scratch()
  await gitOk(worktree, ["init", "-q", "-b", "plans/other"])
  await mkdir(join(worktree, "src"))
  await writePlan(worktree, "0002-elsewhere")
  sessionLocations["plan-author"] = join(worktree, "src")
  const result = JSON.parse(
    (await tool.execute({ path: "docs/plans/0002-elsewhere" }, execution("plan-author"))).content,
  ) as { ok: boolean; slug: string }
  expect(result.ok).toBe(true)
  expect(result.slug).toBe("0002-elsewhere")
})

test("validate_plan resolves a relative path against an explicit root inside the session checkout", async () => {
  const tool = await fixture()
  await writePlan(root, "0003-rooted")
  sessionLocations["plan-author"] = root
  const result = JSON.parse(
    (await tool.execute({ path: "docs/plans/0003-rooted", root }, execution("plan-author")))
      .content,
  ) as { ok: boolean; slug: string }
  expect(result).toMatchObject({ ok: true, slug: "0003-rooted" })
})

test("validate_plan refuses an absolute path or a root outside the session checkout before reading it", async () => {
  const tool = await fixture()
  const outside = await scratch()
  await writePlan(outside, "0004-foreign")
  sessionLocations["plan-author"] = root
  const absolute = JSON.parse(
    (
      await tool.execute(
        { path: join(outside, "docs/plans/0004-foreign") },
        execution("plan-author"),
      )
    ).content,
  ) as { ok: boolean; issues: string[] }
  expect(absolute).toEqual({
    ok: false,
    issues: ["refused: plan path must be inside this session's checkout"],
  })
  const foreignRoot = JSON.parse(
    (
      await tool.execute(
        { path: "docs/plans/0004-foreign", root: outside },
        execution("plan-author"),
      )
    ).content,
  ) as { ok: boolean; issues: string[] }
  expect(foreignRoot.ok).toBe(false)
  expect(foreignRoot.issues).toEqual(["refused: plan path must be inside this session's checkout"])
})

test("validate_plan refuses a relative root and an unlocatable session instead of using the cwd", async () => {
  const tool = await fixture()
  const relativeRoot = JSON.parse(
    (await tool.execute({ path: "docs/plans/0001-x", root: "." }, execution("unknown"))).content,
  ) as { ok: boolean; issues: string[] }
  expect(relativeRoot).toEqual({ ok: false, issues: ["root must be an absolute repository path"] })
  const unlocated = JSON.parse(
    (await tool.execute({ path: "docs/plans/0001-x" }, execution("unknown"))).content,
  ) as { ok: boolean; issues: string[] }
  expect(unlocated.ok).toBe(false)
  expect(unlocated.issues.join("\n")).toContain(
    "cannot determine the session's repository directory",
  )
})

test("validate_plan refuses a blank path before resolving the session checkout", async () => {
  const tool = await fixture()
  sessionLocations["plan-author"] = root
  const results = await Promise.all(
    ["", "   "].map(
      async (path) =>
        JSON.parse((await tool.execute({ path }, execution("plan-author"))).content) as unknown,
    ),
  )
  expect(results).toEqual([
    { ok: false, issues: ["path is required"] },
    { ok: false, issues: ["path is required"] },
  ])
  expect(locationLookups).toBe(0)
})

test("validate_plan refuses an authored plan that mixes a gated task with normal tasks", async () => {
  const tool = await fixture()
  const slug = "0004-gated"
  await writePlan(root, slug)
  const gated = TASK.replace("id: a", "id: b")
    .replace('title: "A"', 'title: "B"')
    .replace("gated: false", "gated: true")
    .replace("src/a.ts", "src/b.ts")
    .replace("# A", "# B")
  await writeFile(join(root, "docs", "plans", slug, "tasks", "0102-b.md"), gated)
  sessionLocations["plan-author"] = root
  const result = JSON.parse(
    (await tool.execute({ path: `docs/plans/${slug}`, root }, execution("plan-author"))).content,
  ) as { ok: boolean; issues: string[] }
  expect(result.ok).toBe(false)
  expect(result.issues.join("\n")).toContain("task 'b' sets gated: true")
  expect(result.issues.join("\n")).not.toContain("task 'a' sets gated: true")
})

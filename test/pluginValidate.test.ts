import { afterEach, expect, test } from "bun:test"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Context as PluginContext } from "@opencode/plugin/promise/plugin"
import { gitOk } from "../src/git.ts"
import { setupMakina } from "../src/plugin.ts"
import { withPluginHooks } from "./pluginHooks.ts"

let root = ""

afterEach(async () => {
  if (root) await rm(root, { recursive: true, force: true })
})

interface Tool {
  execute: (input: unknown) => Promise<{ content: string }>
}

async function fixture(): Promise<Tool> {
  root = await mkdtemp(join(tmpdir(), "makina-plugin-validate-"))
  await gitOk(root, ["init", "-q", "-b", "main"])
  const tools = new Map<string, Tool>()
  const context = {
    session: {},
    tool: {
      transform: async (callback: (editor: unknown) => void) =>
        callback({
          namespace: () => undefined,
          add: (registered: Tool & { name: string }) => tools.set(registered.name, registered),
        }),
    },
    command: {
      transform: async (callback: (editor: unknown) => void) => callback({ add: () => undefined }),
    },
  } as unknown as PluginContext
  await setupMakina(withPluginHooks(context).context)
  const tool = tools.get("validate_plan")
  if (!tool) throw new Error("validate_plan tool was not registered")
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
  await gitOk(root, ["config", "user.name", "test"])
  await gitOk(root, ["config", "user.email", "test@example.invalid"])
  await gitOk(root, ["add", "."])
  await gitOk(root, ["commit", "-qm", "chore: plan fixture"])
  await mkdir(join(planDir, "execution"), { recursive: true })
  await writeFile(join(planDir, "execution", "pending.ts"), "export {}\n")
  const result = JSON.parse((await tool.execute({ path: planDir, root })).content) as {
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

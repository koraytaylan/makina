/** The `validate_plan` tool of a loaded plugin over a fresh repository, and the plan fixtures its tests write. */
import { mkdir, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { SESSION_ID_FIELD } from "@makina/core/externalKeys.ts"
import { initTestRepository } from "@makina/core/test/execution.ts"
import { setupMakina } from "../src/plugin.ts"
import { pluginRegistry, withPluginHooks } from "./pluginHooks.ts"

interface Tool {
  name: string
  execute: (input: unknown, execution?: unknown) => Promise<{ content: string }>
}

/** A loaded plugin's `validate_plan` tool over the repository at `root`. */
interface ValidateFixture {
  tool: Tool
  root: string
  /** Session locations by id; an unknown session has no location metadata. */
  sessionLocations: Record<string, string>
  /** Host session lookups issued since the fixture was created. */
  lookups: () => number
  /** Unloads the plugin instance; the test file's own `afterEach` calls it. */
  dispose: () => Promise<void>
}

/** Load the plugin over a fresh repository in a `scratch` directory and return its `validate_plan` tool. */
async function validateToolFixture(scratch: () => Promise<string>): Promise<ValidateFixture> {
  const root = await scratch()
  await initTestRepository(root)
  const sessionLocations: Record<string, string> = {}
  let locationLookups = 0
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
  const dispose = await setupMakina(withPluginHooks(context).context)
  const tool = tools.get("validate_plan")
  if (!tool) {
    await dispose()
    throw new Error("validate_plan tool was not registered")
  }
  return { tool, root, sessionLocations, lookups: () => locationLookups, dispose }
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

/** The tool execution of session `sessionId`. */
const execution = (sessionId: string) => ({
  [SESSION_ID_FIELD]: sessionId,
  signal: new AbortController().signal,
})

export type { Tool, ValidateFixture }
export { ARCHITECTURE, execution, TASK, validateToolFixture, writePlan }

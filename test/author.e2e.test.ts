/**
 * Mock-model test for the standalone plan-authoring flow: the authoring
 * protocol rides entirely in the prompt (no agent file), edit scope comes
 * from session permission rules, and the scripted "author" writes a real,
 * contract-valid plan directory. No model calls, no OpenCode server.
 */
import { afterEach, describe, expect, test } from "bun:test"
import { mkdir, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { execFile } from "node:child_process"
import { runPlanAuthor, existingPlans, nextPlanNumber } from "../src/author.ts"
import { AUTHOR_RULES } from "../src/prompts.ts"
import { validatePlan } from "../src/plan.ts"
import type { SessionApi } from "../src/sessions.ts"

let roots: string[] = []

afterEach(async () => {
  for (const root of roots) await rm(root, { recursive: true, force: true })
  roots = []
})

function sh(cwd: string, command: string): Promise<{ code: number; output: string }> {
  return new Promise((resolve) => {
    execFile("/bin/bash", ["-c", command], { cwd }, (error, stdout, stderr) => {
      resolve({ code: (error as { code?: number } | null)?.code ?? 0, output: `${stdout}\n${stderr}` })
    })
  })
}

const ARCHITECTURE = `# Architecture

## Invariants

| id | invariant | guards | enforced at |
|---|---|---|---|
| INV-1 | mathmod functions return correct integers | \`export function add(\` | checks/verify-mathmod.ts |

## State

None — nothing.

## Untrusted inputs

None — nothing.
`

const TASK_0101 = `---
id: add-math-functions
title: "Add math functions to mathmod"
workstream: "0001"
kind: task
depends_on: []
gated: false
touches:
  - src/mathmod.ts
status: todo
merged_as: ""
---
# Add math functions to mathmod

**Steps:**
1. Create \`src/mathmod.ts\` exporting \`add(a, b)\`.

- **Done when:** \`bun run checks/verify-mathmod.ts\` exits 0 proving \`add(2, 3) === 5\`. [INV-1]
`

class FakeApi implements SessionApi {
  private lastPrompt = ""
  private lastCreate: Record<string, unknown> = {}
  private replies: string[] = []
  private promptCount = 0
  private root = ""

  constructor(private onPrompt?: (root: string, prompt: string) => Promise<string>) {}

  bindRoot(root: string) {
    this.root = root
  }

  async create(input?: Record<string, unknown>): Promise<{ id: string }> {
    this.lastCreate = input ?? {}
    return { id: "author-1" }
  }
  async get(): Promise<Record<string, unknown>> {
    return { id: "author-1" }
  }
  async remove(): Promise<void> {}
  async update(): Promise<void> {}
  async prompt(input: Record<string, unknown>): Promise<unknown> {
    this.lastPrompt = String(input.text ?? "")
    this.promptCount++
    const reply = await this.onPrompt?.(this.root, this.lastPrompt)
    this.replies.push(reply ?? "OK")
    return {}
  }
  async wait(): Promise<unknown> {
    return undefined
  }
  async context(): Promise<readonly unknown[]> {
    const reply = this.replies[this.replies.length - 1] ?? ""
    return [{ type: "assistant", id: `msg-${this.promptCount}`, content: [{ type: "text", text: reply }] }] as const
  }
  get saw() {
    return { create: this.lastCreate, prompt: this.lastPrompt }
  }
}

async function buildRepo(name: string): Promise<string> {
  const root = join(tmpdir(), `makina-author-${name}-${Math.random().toString(36).slice(2)}`)
  roots.push(root)
  await mkdir(join(root, "docs", "plans"), { recursive: true })
  await writeFile(join(root, "README.md"), "# mathmod\n\n## Quality gates\n\n- `bun run checks/verify-mathmod.ts` must pass (exit 0).\n")
  await mkdir(join(root, "checks"), { recursive: true })
  await writeFile(join(root, "checks", "verify-mathmod.ts"), `import { add } from "../src/mathmod.ts"\nif (add(2, 3) !== 5) process.exit(1)\n`)
  // An existing plan to exercise numbering.
  const existing = join(root, "docs", "plans", "0003-existing-thing")
  await mkdir(join(existing, "tasks"), { recursive: true })
  await writeFile(join(existing, "SCOPE.md"), "# scope\n")
  await writeFile(join(existing, "ARCHITECTURE.md"), ARCHITECTURE)
  await writeFile(join(existing, "STATUS.md"), "# status\n")
  await writeFile(
    join(existing, "tasks", "0101-thing.md"),
    `---\nid: thing\ntitle: "T"\nworkstream: "0001"\nkind: task\ndepends_on: []\ngated: false\ntouches:\n  - src/thing.ts\nstatus: done\nmerged_as: "abc"\n---\n# T\n\n**Steps:**\n1. s\n\n- **Done when:** \`bun run x\` exits 0. [INV-1]\n`,
  )
  await sh(root, "git init -q -b main && git config user.email t@e.invalid && git config user.name test && git add -A && git commit -qm 'chore: test repo'")
  return root
}

describe("plan numbering", () => {
  test("next number is max+1, zero-padded", () => {
    expect(nextPlanNumber([])).toBe("0001")
    expect(nextPlanNumber(["0001-a", "0003-c"])).toBe("0004")
  })
})

describe("standalone plan authoring (mock model)", () => {
  test("the protocol rides in the prompt; the scripted author publishes a valid plan", async () => {
    const root = await buildRepo("standalone")

    // The scripted "author": on receiving the protocol, publish a contract-valid plan and report.
    const api = new FakeApi(async (repoRoot, prompt) => {
      expect(prompt).toContain("Your plan number is 0004")
      const planDir = join(repoRoot, "docs", "plans", "0004-add-math-functions")
      await mkdir(join(planDir, "tasks"), { recursive: true })
      await writeFile(join(planDir, "SCOPE.md"), "# Add math functions\n")
      await writeFile(join(planDir, "ARCHITECTURE.md"), ARCHITECTURE)
      await writeFile(join(planDir, "STATUS.md"), "# Plan 0004 — status\n\n| Run state | Tasks |\n|---|---|\n| Not started | 0/1 |\n")
      await writeFile(join(planDir, "tasks", "0101-add-math-functions.md"), TASK_0101)
      await sh(repoRoot, "git add docs/plans/0004-add-math-functions && git commit -qm 'chore: author plan 0004-add-math-functions'")
      return `Plan docs/plans/0004-add-math-functions: 1 task, 1 wave, INV-1, validator ok: true.\nRun it with /makina-implement 0004.`
    })
    api.bindRoot(root)

    const notes: string[] = []
    const report = await runPlanAuthor({
      api,
      permission: { rules: async () => undefined },
      root,
      invokingSessionID: "parent-1",
      objective: "add integer math functions with a unit suite",
      model: "test/author-model",
      note: (text) => notes.push(text),
    })
    expect(report).toContain("0004-add-math-functions")
    expect(report).toContain("/makina-implement 0004")

    // The invoking chat is told about the spawn before any model work starts.
    expect(notes).toHaveLength(1)
    expect(notes[0]).toContain("plan 0004: authoring session author-1 spawned")
    expect(notes[0]).toContain("add integer math functions with a unit suite")

    // What the host did before any "model" work:
    const plans = await existingPlans(root)
    expect(plans).toEqual(["0003-existing-thing", "0004-add-math-functions"])
    const created = api.saw.create
    expect(created.parentID).toBe("parent-1")
    expect(created.agent).toBe("build")
    expect(String((created.location as { directory: string }).directory)).toBe(root)
    expect(created.permissions).toEqual(AUTHOR_RULES)
    expect(created.model).toEqual({ providerID: "test", id: "author-model" })
    expect(api.saw.prompt).toContain("You are authoring a Makina-style plan for the makina factory")
    expect(api.saw.prompt).toContain("add integer math functions with a unit suite")
    expect(api.saw.prompt).toContain("0003-existing-thing")
    expect(api.saw.prompt).toContain("makina_validate_plan")

    // The published plan validates against the contract.
    const { plan, issues } = await validatePlan(join(root, "docs", "plans", "0004-add-math-functions"))
    expect(issues).toEqual([])
    expect(plan?.tasks[0].id).toBe("add-math-functions")

    // And it was committed.
    const log = await sh(root, "git log --format='%s' -- docs/plans/0004-add-math-functions")
    expect(log.output).toContain("chore: author plan 0004-add-math-functions")
  }, 60_000)
})
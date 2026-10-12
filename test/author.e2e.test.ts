/**
 * Mock-model tests for the standalone plan-authoring flow: the authoring
 * protocol rides entirely in the prompt (no agent file), edit scope comes
 * from session permission rules, and the scripted "author" writes a real,
 * contract-valid draft into the staging area outside the repository — the
 * repository itself receives no files and no commits until approval
 * publishes the draft under docs/plans/. No model calls, no OpenCode server.
 */
import { afterEach, describe, expect, test } from "bun:test"
import { mkdir, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { execFile } from "node:child_process"
import { approvePlan, existingPlans, nextPlanNumber, runPlanAuthor } from "../src/author.ts"
import { draftsDir, listDrafts } from "../src/drafts.ts"
import { authorRules } from "../src/prompts.ts"
import { validatePlan } from "../src/plan.ts"
import type { SessionApi } from "../src/sessions.ts"

let roots: string[] = []
let stagingBases: string[] = []

afterEach(async () => {
  for (const root of roots) await rm(root, { recursive: true, force: true })
  roots = []
  for (const base of stagingBases) await rm(base, { recursive: true, force: true })
  stagingBases = []
  delete process.env.MAKINA_DRAFTS_DIR
})

/** Point draft staging at a disposable directory for one test. */
function stagingFor(): void {
  const base = join(tmpdir(), `makina-drafts-${Math.random().toString(36).slice(2)}`)
  stagingBases.push(base)
  process.env.MAKINA_DRAFTS_DIR = base
}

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

/** Stage a contract-valid draft in the staging area, without any session. */
async function stageDraft(root: string, name: string): Promise<string> {
  const dir = join(draftsDir(root), name)
  await mkdir(join(dir, "tasks"), { recursive: true })
  await writeFile(join(dir, "SCOPE.md"), "# Add math functions\n")
  await writeFile(join(dir, "ARCHITECTURE.md"), ARCHITECTURE)
  await writeFile(join(dir, "STATUS.md"), `# Plan ${name} — status\n\n| Run state | Tasks |\n|---|---|\n| Not started | 0/1 |\n`)
  await writeFile(join(dir, "tasks", "0101-add-math-functions.md"), TASK_0101)
  return dir
}

describe("plan numbering", () => {
  test("next number is max+1, zero-padded", () => {
    expect(nextPlanNumber([])).toBe("0001")
    expect(nextPlanNumber(["0001-a", "0003-c"])).toBe("0004")
  })
})

describe("standalone plan authoring (mock model)", () => {
  test("the draft is staged outside the repository; the repository sees no files and no commits", async () => {
    stagingFor()
    const root = await buildRepo("standalone")

    // The scripted "author": on receiving the protocol, write a contract-valid draft into the staging area and report.
    const api = new FakeApi(async (repoRoot, prompt) => {
      expect(prompt).toContain("Your plan number is 0004")
      const staging = draftsDir(repoRoot)
      expect(prompt).toContain(staging)
      const planDir = join(staging, "0004-add-math-functions")
      await mkdir(join(planDir, "tasks"), { recursive: true })
      await writeFile(join(planDir, "SCOPE.md"), "# Add math functions\n")
      await writeFile(join(planDir, "ARCHITECTURE.md"), ARCHITECTURE)
      await writeFile(join(planDir, "STATUS.md"), "# Plan 0004 — status\n\n| Run state | Tasks |\n|---|---|\n| Not started | 0/1 |\n")
      await writeFile(join(planDir, "tasks", "0101-add-math-functions.md"), TASK_0101)
      return `Draft ${planDir}: 1 task, 1 wave, INV-1, validator ok: true.\nApprove it with /makina-plan-approve 0004.`
    })
    api.bindRoot(root)

    const notes: string[] = []
    const report = await runPlanAuthor({
      api,
      root,
      invokingSessionID: "parent-1",
      objective: "add integer math functions with a unit suite",
      model: "test/author-model",
      note: (text) => notes.push(text),
    })
    expect(report).toContain("0004-add-math-functions")
    expect(report).toContain("/makina-plan-approve 0004")

    // The invoking chat is told about the spawn — and that the repository stays untouched — before any model work.
    // Exactly one note, framed at the boundary: the authoring session does the work, and no live relays
    // follow (every injected message wakes the invoking session's agent into a model turn).
    expect(notes).toHaveLength(1)
    expect(notes[0]).toContain("plan 0004: authoring session author-1 started")
    expect(notes[0]).toContain("add integer math functions with a unit suite")
    expect(notes[0]).toContain("outside the repository")
    expect(notes[0]).toContain("/makina-plan-approve")
    expect(notes[0]).toContain("this chat receives the author's report when the draft is complete")
    expect(notes[0]).not.toContain("live worker updates will appear in this chat")

    // What the host did before any "model" work:
    const created = api.saw.create
    expect(created.parentID).toBe("parent-1")
    expect(created.agent).toBe("build")
    expect(String((created.location as { directory: string }).directory)).toBe(root)
    expect(created.permissions).toEqual(authorRules(draftsDir(root)))
    expect(created.model).toEqual({ providerID: "test", id: "author-model" })
    expect(api.saw.prompt).toContain("You are authoring a Makina-style plan for the makina factory")
    expect(api.saw.prompt).toContain("add integer math functions with a unit suite")
    expect(api.saw.prompt).toContain("0003-existing-thing")
    expect(api.saw.prompt).toContain("makina_validate_plan")
    expect(api.saw.prompt).toContain("/makina-plan-review 0004")
    expect(api.saw.prompt).toContain("/makina-plan-approve 0004")
    expect(api.saw.prompt).not.toContain("git commit")

    // The session rules keep the repository read-only: every edit denied except
    // the staging area, external_directory allowed for it, and git writes denied.
    const rules = authorRules(draftsDir(root))
    const rule = (action: string, resource: string) => rules.find((r) => r.action === action && r.resource === resource)
    expect(rule("edit", "*")?.effect).toBe("deny")
    expect(rule("edit", `${draftsDir(root)}/*`)?.effect).toBe("allow")
    expect(rule("external_directory", `${draftsDir(root)}/*`)?.effect).toBe("allow")
    expect(rule("shell", "git commit*")?.effect).toBe("deny")
    expect(rule("shell", "git add*")?.effect).toBe("deny")

    // The repository saw no files and no commits whatsoever.
    expect(await existingPlans(root)).toEqual(["0003-existing-thing"])
    const status = await sh(root, "git status --porcelain")
    expect(status.output.trim()).toBe("")
    const log = await sh(root, "git log --oneline")
    expect(log.output.trim().split("\n")).toHaveLength(1)

    // The staged draft validates against the contract.
    const { plan, issues } = await validatePlan(join(draftsDir(root), "0004-add-math-functions"))
    expect(issues).toEqual([])
    expect(plan?.tasks[0].id).toBe("add-math-functions")
    expect(await listDrafts(root)).toEqual(["0004-add-math-functions"])
  }, 60_000)

  test("pending drafts are counted in the numbering", async () => {
    stagingFor()
    const root = await buildRepo("numbering")
    await stageDraft(root, "0004-add-math-functions")
    const api = new FakeApi(async (_repoRoot, prompt) => {
      expect(prompt).toContain("Your plan number is 0005")
      expect(prompt).toContain("Drafts already staged for approval: 0004-add-math-functions")
      return "draft complete"
    })
    api.bindRoot(root)
    const report = await runPlanAuthor({
      api,
      root,
      invokingSessionID: "parent-1",
      objective: "a second plan",
      invokingModel: "test/inherited-model",
      note: () => {},
    })
    expect(report).toBe("draft complete")
    // The author role is unset in factory.toml, so the authoring session
    // inherits the invoking session's model — never spawned model-less.
    expect(api.saw.create.model).toEqual({ providerID: "test", id: "inherited-model" })
  }, 60_000)

  test("the config's author model wins over the invoking session's model", async () => {
    stagingFor()
    const root = await buildRepo("role-wins")
    const api = new FakeApi(async () => "draft complete")
    api.bindRoot(root)
    await runPlanAuthor({
      api,
      root,
      invokingSessionID: "parent-1",
      objective: "anything",
      model: "test/author-model",
      invokingModel: "test/inherited-model",
      note: () => {},
    })
    expect(api.saw.create.model).toEqual({ providerID: "test", id: "author-model" })
  }, 60_000)

  test("authoring refuses when no model exists at all", async () => {
    stagingFor()
    const root = await buildRepo("no-model")
    const api = new FakeApi()
    api.bindRoot(root)
    await expect(
      runPlanAuthor({
        api,
        root,
        invokingSessionID: "parent-1",
        objective: "anything",
        note: () => {},
      }),
    ).rejects.toThrow(/refused: no model for the author role/)
    expect(api.saw.create).toEqual({})
  }, 60_000)
})

describe("plan approval", () => {
  test("approval publishes the draft under docs/plans/ and commits only it", async () => {
    stagingFor()
    const root = await buildRepo("approve")
    await stageDraft(root, "0004-add-math-functions")

    const report = await approvePlan({ root, arg: "0004", log: () => {} })
    expect(report).toContain("approved: plan 0004-add-math-functions published at docs/plans/0004-add-math-functions")
    expect(report).toContain("- add-math-functions: Add math functions to mathmod")
    expect(report).toContain("implementation was not started")
    expect(report).not.toContain("Run it with")

    // The published plan validates, the draft is consumed, and the repository is clean.
    const { issues } = await validatePlan(join(root, "docs", "plans", "0004-add-math-functions"))
    expect(issues).toEqual([])
    expect(await listDrafts(root)).toEqual([])
    const status = await sh(root, "git status --porcelain")
    expect(status.output.trim()).toBe("")
    const log = await sh(root, "git log --format='%s'")
    expect(log.output).toContain("chore: author plan 0004-add-math-functions")
    // The commit holds exactly the plan directory.
    const files = await sh(root, "git show --stat --format='' HEAD")
    expect(files.output).toContain("docs/plans/0004-add-math-functions/SCOPE.md")
    expect(files.output).not.toContain("checks/verify-mathmod.ts")

    // Approving again finds nothing staged.
    const again = await approvePlan({ root, arg: "", log: () => {} })
    expect(again).toStartWith("nothing to approve")
  }, 60_000)

  test("an empty argument approves the only draft; several drafts are listed instead", async () => {
    stagingFor()
    const root = await buildRepo("approve-empty")
    await stageDraft(root, "0004-add-math-functions")
    const report = await approvePlan({ root, arg: "", log: () => {} })
    expect(report).toContain("approved: plan 0004-add-math-functions")

    await stageDraft(root, "0005-second")
    await mkdir(join(draftsDir(root), "0006-third"), { recursive: true })
    const ambiguous = await approvePlan({ root, arg: "", log: () => {} })
    expect(ambiguous).toStartWith("several drafts are staged")
    expect(ambiguous).toContain("0005-second")
    expect(ambiguous).toContain("0006-third")

    const missing = await approvePlan({ root, arg: "9999", log: () => {} })
    expect(missing).toStartWith("no staged draft matches '9999'")
  }, 60_000)

  test("an invalid draft is refused fail-closed and stays staged", async () => {
    stagingFor()
    const root = await buildRepo("approve-invalid")
    const draft = await stageDraft(root, "0004-add-math-functions")
    await rm(join(draft, "STATUS.md"))

    const report = await approvePlan({ root, arg: "0004", log: () => {} })
    expect(report).toStartWith("refused: draft 0004-add-math-functions does not satisfy the authoring contract")
    expect(report).toContain("missing STATUS.md")

    // Nothing was written or committed, and the draft survives for fixing.
    expect(await existingPlans(root)).toEqual(["0003-existing-thing"])
    const log = await sh(root, "git log --oneline")
    expect(log.output.trim().split("\n")).toHaveLength(1)
    expect(await listDrafts(root)).toEqual(["0004-add-math-functions"])
  }, 60_000)

  test("a draft whose number was taken since drafting is renumbered at publish", async () => {
    stagingFor()
    const root = await buildRepo("approve-collision")
    // A plan lands at 0004 after the draft was staged as 0004.
    await mkdir(join(root, "docs", "plans", "0004-taken"), { recursive: true })
    await sh(root, "git add -A && git commit -qm 'chore: land 0004-taken'")
    await stageDraft(root, "0004-add-math-functions")

    const report = await approvePlan({ root, arg: "0004", log: () => {} })
    expect(report).toContain("approved: plan 0005-add-math-functions published at docs/plans/0005-add-math-functions")
    expect(report).toContain("renumbered from draft 0004-add-math-functions")
    expect(report).toContain("implementation was not started")
    expect(report).not.toContain("Run it with")

    // Name references inside the plan were rewritten.
    const { issues } = await validatePlan(join(root, "docs", "plans", "0005-add-math-functions"))
    expect(issues).toEqual([])
    const statusText = await Bun.file(join(root, "docs", "plans", "0005-add-math-functions", "STATUS.md")).text()
    expect(statusText).toContain("0005-add-math-functions")
    expect(statusText).not.toContain("0004-add-math-functions")
    const log = await sh(root, "git log --format='%s'")
    expect(log.output).toContain("chore: author plan 0005-add-math-functions")
  }, 60_000)
})

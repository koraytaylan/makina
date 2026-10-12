/**
 * Mock-model tests for the in-thread plan-authoring flow: the authoring
 * protocol rides entirely in the prompt submitted to the invoking session
 * (no child session, no agent file), the scripted "author" — the main
 * thread's agent — writes a real, contract-valid draft into the staging
 * area outside the repository, and the repository itself receives no files
 * and no commits until approval publishes the draft under docs/plans/.
 * No model calls, no OpenCode server.
 */
import { afterEach, describe, expect, test } from "bun:test"
import { mkdir, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { execFile } from "node:child_process"
import { approvePlan, existingPlans, nextPlanNumber, startPlanAuthor } from "../src/author.ts"
import { draftsDir, listDrafts } from "../src/drafts.ts"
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
  private lastSessionID = ""
  private lastDelivery: unknown
  private root = ""
  created: Record<string, unknown> | undefined

  constructor(private onPrompt?: (root: string, prompt: string) => Promise<void>) {}

  bindRoot(root: string) {
    this.root = root
  }

  async create(input?: Record<string, unknown>): Promise<{ id: string }> {
    this.created = input ?? {}
    return { id: "child-1" }
  }
  async get(): Promise<Record<string, unknown>> {
    return { id: this.lastSessionID || "main-1" }
  }
  async remove(): Promise<void> {}
  async update(): Promise<void> {}
  async prompt(input: Record<string, unknown>): Promise<unknown> {
    this.lastPrompt = String(input.text ?? "")
    this.lastSessionID = String(input.sessionID ?? "")
    this.lastDelivery = input.delivery
    await this.onPrompt?.(this.root, this.lastPrompt)
    return {}
  }
  async wait(): Promise<unknown> {
    return undefined
  }
  async context(): Promise<readonly unknown[]> {
    return [] as const
  }
  get saw() {
    return { created: this.created, prompt: this.lastPrompt, sessionID: this.lastSessionID, delivery: this.lastDelivery }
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

describe("in-thread plan authoring (handoff)", () => {
  test("the four-pass protocol is handed to the invoking session as a prompt, and the draft lands outside the repository", async () => {
    stagingFor()
    const root = await buildRepo("handoff")

    // The scripted "author" — the main thread's agent: on receiving the protocol in
    // this conversation, write a contract-valid draft into the staging area and report.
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
    })
    api.bindRoot(root)

    const logged: string[] = []
    await startPlanAuthor({
      api,
      root,
      invokingSessionID: "main-1",
      objective: "add integer math functions with a unit suite",
      log: (message) => logged.push(message),
    })

    // The protocol was submitted to the invoking session itself — no child session exists.
    expect(api.saw.sessionID).toBe("main-1")
    expect(api.saw.delivery).toBe("steer")
    expect(api.saw.created).toBeUndefined()

    // The mandate is the full authoring protocol, evolving in this conversation:
    // the objective is visible, the draft is staged outside the repository, and
    // critics/research run as subagents spawned from here.
    expect(api.saw.prompt).toContain("You are authoring a Makina-style plan for the makina factory, right here in this conversation")
    expect(api.saw.prompt).toContain("add integer math functions with a unit suite")
    expect(api.saw.prompt).toContain("0003-existing-thing")
    expect(api.saw.prompt).toContain("spawn subagents from here")
    expect(api.saw.prompt).toContain("`explore` subagents for research and criticism")
    expect(api.saw.prompt).toContain("makina_validate_plan")
    expect(api.saw.prompt).toContain("/makina-plan-review 0004")
    expect(api.saw.prompt).toContain("/makina-plan-approve 0004")
    expect(api.saw.prompt).toContain("keep it untouched")
    expect(api.saw.prompt).not.toContain("git commit")

    // The handoff is logged once; the conversation itself carries the live progress.
    expect(logged).toHaveLength(1)
    expect(logged[0]).toContain("plan 0004: authoring protocol handed to the invoking session")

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
    })
    api.bindRoot(root)
    await startPlanAuthor({
      api,
      root,
      invokingSessionID: "main-1",
      objective: "a second plan",
      log: () => {},
    })
    expect(api.saw.prompt).toContain("Your plan number is 0005")
    expect(api.saw.created).toBeUndefined()
  }, 60_000)

  test("the command's delivery mode rides on the handoff prompt", async () => {
    stagingFor()
    const root = await buildRepo("delivery")
    const api = new FakeApi()
    api.bindRoot(root)
    await startPlanAuthor({
      api,
      root,
      invokingSessionID: "main-1",
      objective: "a queued plan",
      delivery: "queue",
      log: () => {},
    })
    expect(api.saw.delivery).toBe("queue")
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

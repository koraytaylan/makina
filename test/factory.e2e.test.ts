/**
 * Mock-model end-to-end tests for the factory FSM. The SessionApi seam is
 * faked with scripted "model" replies; every host-side behavior — git repo,
 * worktrees, gates, frontmatter, merges, landing, roll-up, purge — runs for
 * real. No model calls, no OpenCode server, no runtimes beyond bun itself:
 * the proof commands are `bun run checks/verify-*.ts` scripts shipped in the
 * fixture repo.
 *
 * Sessions are dispatched by their title: the factory reuses a session for
 * follow-ups (gate briefings, review checklists, verdict retries), so the
 * reliable way to tell a developer from a reviewer is what it was spawned as.
 */
import { afterEach, describe, expect, test } from "bun:test"
import { mkdir, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { execFile } from "node:child_process"
import type { FactoryConfig } from "../src/types.ts"
import { parseFactoryConfig } from "../src/config.ts"
import { runFactory } from "../src/factory.ts"
import { loadPlan } from "../src/plan.ts"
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

const MATHMOD_TS = `export function add(a: number, b: number): number {
  return a + b
}

export function multiply(a: number, b: number): number {
  return a * b
}
`
const MATHOPS_TS = `export function negate(a: number): number {
  return -a
}
`
const VERIFY_MATHMOD = `import { add, multiply } from "../src/mathmod.ts"

if (add(2, 3) !== 5) {
  console.error("add is wrong")
  process.exit(1)
}
if (multiply(2, 3) !== 6) {
  console.error("multiply is wrong")
  process.exit(1)
}
console.log("mathmod verified")
`
const VERIFY_MATHOPS = `import { negate } from "../src/mathops.ts"

if (negate(5) !== -5) {
  console.error("negate is wrong")
  process.exit(1)
}
console.log("mathops verified")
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
1. Create \`src/mathmod.ts\` exporting \`add(a, b)\` and \`multiply(a, b)\`.

- **Done when:** \`bun run checks/verify-mathmod.ts\` exits 0 proving \`add(2, 3) === 5\` and \`multiply(2, 3) === 6\`. [INV-1]
`
const TASK_0102 = `---
id: add-negate-function
title: "Add negate() to mathops"
workstream: "0001"
kind: task
depends_on: [add-math-functions]
gated: false
touches:
  - src/mathops.ts
status: todo
merged_as: ""
---
# Add negate() to mathops

**Steps:**
1. Create \`src/mathops.ts\` exporting \`negate(a)\`.

- **Done when:** \`bun run checks/verify-mathops.ts\` exits 0 proving \`negate(5) === -5\`. [INV-2]
`

interface FakeSession {
  id: string
  title: string
  directory: string
  promptCount: number
  prompts: string[]
  replies: string[]
}

type ScriptHandler = (input: { session: FakeSession; prompt: string }) => Promise<string> | string

interface Script {
  develop?: ScriptHandler
  review?: ScriptHandler
  fix?: ScriptHandler
  resolve?: ScriptHandler
  integration?: ScriptHandler
  integrationFix?: ScriptHandler
}

class FakeApi implements SessionApi {
  private sessions = new Map<string, FakeSession>()
  private counter = 0
  readonly sent: Array<{ title: string; prompt: string }> = []
  readonly created: Array<{ title: string; model: unknown }> = []

  constructor(private script: Script) {}

  async create(input?: Record<string, unknown>): Promise<{ id: string }> {
    const id = `fake-${++this.counter}`
    const record = input ?? {}
    const location = record.location as { directory?: string } | undefined
    const title = String(record.title ?? "")
    this.sessions.set(id, {
      id,
      title,
      directory: location?.directory ?? "",
      promptCount: 0,
      prompts: [],
      replies: [],
    })
    this.created.push({ title, model: record.model })
    return { id }
  }

  async get(input: { sessionID: string }): Promise<Record<string, unknown>> {
    const session = this.sessions.get(input.sessionID)
    if (!session) throw new Error("session is gone")
    return { id: session.id }
  }

  async remove(input: { sessionID: string }): Promise<void> {
    this.sessions.delete(input.sessionID)
  }

  async update(): Promise<void> {}

  async synthetic?(): Promise<unknown> {
    return undefined
  }

  private handlerFor(session: FakeSession): ScriptHandler | undefined {
    const title = session.title
    if (title.includes("integration fix")) return this.script.integrationFix
    if (title.includes("integration round")) return this.script.integration
    if (title.includes("] fix")) return this.script.fix
    if (title.includes("] review")) return this.script.review
    if (title.includes("] develop") || title.includes("] resolve")) return this.script.develop ?? this.script.resolve
    return undefined
  }

  async prompt(input: Record<string, unknown>): Promise<unknown> {
    const session = this.sessions.get(String(input.sessionID))
    if (!session) throw new Error("session is gone")
    const text = String(input.text ?? "")
    session.promptCount++
    session.prompts.push(text)
    this.sent.push({ title: session.title, prompt: text })
    const reply = (await this.handlerFor(session)?.({ session, prompt: text })) ?? "OK"
    session.replies.push(reply)
    return {}
  }

  async wait(): Promise<unknown> {
    return undefined
  }

  async context(input: { sessionID: string }): Promise<readonly unknown[]> {
    const session = this.sessions.get(input.sessionID)
    if (!session) throw new Error("session is gone")
    const reply = session.replies[session.replies.length - 1] ?? ""
    return [{ type: "assistant", id: `msg-${session.promptCount}`, content: [{ type: "text", text: reply }] }] as const
  }
}

async function buildRepo(name: string, gateCommand: string): Promise<string> {
  const root = join(tmpdir(), `makina-e2e-${name}-${Math.random().toString(36).slice(2)}`)
  roots.push(root)
  const planDir = join(root, "docs", "plans", "0001-add-math-module")
  await mkdir(join(planDir, "tasks"), { recursive: true })
  await mkdir(join(root, ".makina"), { recursive: true })
  await mkdir(join(root, "checks"), { recursive: true })
  await writeFile(join(root, "README.md"), "# mathmod\n\n## Quality gates\n\n- `bun run checks/verify-mathmod.ts` must pass (exit 0).\n")
  await writeFile(
    join(root, ".makina", "factory.toml"),
    `base_branch = "main"\nconcurrency = 1\n\n[models]\ndeveloper = "test/dev-model"\nreviewer = "test/rev-model"\narchitect = "test/arch-model"\n\n[[gates]]\nname = "unit"\ncommand = "${gateCommand}"\n`,
  )
  await writeFile(join(root, "checks", "verify-mathmod.ts"), VERIFY_MATHMOD)
  await writeFile(join(root, "checks", "verify-mathops.ts"), VERIFY_MATHOPS)
  await writeFile(join(root, "docs", "plans", "STATUS.md"), "# Plans — roll-up board\n\n| Plan | Title | Status | Tasks | Outcome | Status doc |\n|---|---|---|---|---|---|\n| 0001 | Add math | 📋 Planned | 0/2 | outcome | [status](0001-add-math-module/STATUS.md) |\n")
  await writeFile(join(planDir, "SCOPE.md"), "# Add a math module\n")
  await writeFile(
    join(planDir, "ARCHITECTURE.md"),
    "# Architecture\n\n## Invariants\n\n| id | invariant | guards | enforced at |\n|---|---|---|---|\n| INV-1 | mathmod functions return correct integers | `export function add(`, `export function multiply(` | checks/verify-mathmod.ts |\n| INV-2 | mathops negate returns the negation | `export function negate(` | checks/verify-mathops.ts |\n\n## State\n\nNone — nothing.\n\n## Untrusted inputs\n\nNone — nothing.\n",
  )
  await writeFile(join(planDir, "STATUS.md"), "# Plan 0001 — status\n")
  await writeFile(join(planDir, "tasks", "0101-add-math-functions.md"), TASK_0101)
  await writeFile(join(planDir, "tasks", "0102-add-negate-function.md"), TASK_0102)
  await sh(root, "git init -q -b main && git config user.email t@e.invalid && git config user.name test && git add -A && git commit -qm 'chore: test repo with mathmod plan'")
  return root
}

interface Harness {
  root: string
  api: FakeApi
  config: FactoryConfig
  notes: string[]
  logs: string[]
  run: () => Promise<string>
}

async function harness(
  name: string,
  gateCommand: string,
  script: Script,
  options: { configText?: string; invokingModel?: string } = {},
): Promise<Harness> {
  const root = await buildRepo(name, gateCommand)
  if (options.configText !== undefined) {
    await writeFile(join(root, ".makina", "factory.toml"), options.configText)
  }
  const api = new FakeApi(script)
  const notes: string[] = []
  const logs: string[] = []
  const config: FactoryConfig = parseFactoryConfig(await Bun.file(join(root, ".makina", "factory.toml")).text())
  const plan = await loadPlan(join(root, "docs", "plans", "0001-add-math-module"))
  plan.relPath = join("docs", "plans", "0001-add-math-module")
  return {
    root,
    api,
    config,
    notes,
    logs,
    run: () =>
      runFactory({
        api,
        root,
        plan,
        config,
        invokingModel: options.invokingModel,
        invokingSessionID: "fake-parent",
        log: (text) => logs.push(text),
        note: (text) => notes.push(text),
      }),
  }
}

/** The scripted "developer": writes the task's real implementation files. */
async function devWork(session: FakeSession, prompt: string): Promise<string> {
  const worktree = session.directory
  await mkdir(join(worktree, "src"), { recursive: true })
  if (prompt.includes("# Task 0101-add-math-functions")) {
    await writeFile(join(worktree, "src", "mathmod.ts"), MATHMOD_TS)
    const check = await sh(worktree, "bun run checks/verify-mathmod.ts")
    return `Implemented. Ran the Done when: exit ${check.code}. Files changed: src/mathmod.ts.`
  }
  if (prompt.includes("# Task 0102-add-negate-function")) {
    await writeFile(join(worktree, "src", "mathops.ts"), MATHOPS_TS)
    const check = await sh(worktree, "bun run checks/verify-mathops.ts")
    return `Implemented. Ran the Done when: exit ${check.code}. Files changed: src/mathops.ts.`
  }
  return "Implemented."
}

function verdictReply(verdict: string, findings: Array<{ title: string; severity?: string; file?: string; fix?: string }> = []): string {
  return `\`\`\`json\n${JSON.stringify({ verdict, findings })}\n\`\`\``
}

const DEVELOP: ScriptHandler = async ({ session, prompt }) => devWork(session, prompt)
const ACCEPT: ScriptHandler = () => verdictReply("ACCEPT")

describe("factory FSM (mock model)", () => {
  test("happy path: both tasks land, roll-up updated, plan purged", async () => {
    const h = await harness("happy", "bun run checks/verify-mathmod.ts", { develop: DEVELOP, review: ACCEPT, integration: ACCEPT })
    const report = await h.run()

    expect(report).toStartWith("completed: plan 0001-add-math-module — 2/2 task(s) landed")
    expect(report).toContain("integration review closed after 1 round(s)")
    // The invoking chat gets exactly one message per run — the framed start note.
    // Per-step progress lives in the server log, because every chat injection
    // wakes the invoking session's agent into a model turn.
    expect(h.notes).toHaveLength(1)
    expect(h.notes[0]).toContain("Factory 0001-add-math-module started: 2 runnable task(s), concurrency 1, base branch main.")
    expect(h.logs).toContain("Factory 0001-add-math-module: developer subagent started for task add-math-functions — Add math functions to mathmod.")
    expect(h.logs).toContain("Factory 0001-add-math-module: reviewer subagent started for task add-math-functions.")
    expect(h.logs).toContain("Factory 0001-add-math-module: all runnable tasks landed; starting integration gates and review.")
    expect(h.logs).toContain("Factory 0001-add-math-module: integration reviewer subagent started (round 1).")
    expect(h.logs.some((line) => line.startsWith("factory 0001-add-math-module: 1/2 landed — add-math-functions landed"))).toBe(true)
    expect(h.logs.some((line) => line.startsWith("factory 0001-add-math-module: 2/2 landed — add-negate-function landed"))).toBe(true)
    const gate = await sh(h.root, "bun run checks/verify-mathmod.ts")
    expect(gate.code).toBe(0)
    const mathops = await sh(h.root, "bun run checks/verify-mathops.ts")
    expect(mathops.code).toBe(0)
    const log = await sh(h.root, "git log --format='%h %s'")
    expect(log.output).toContain("chore: land plan 0001-add-math-module")
    const body = await sh(h.root, "git log -1 --format=%B")
    expect(body.output).toContain("- add-math-functions: Add math functions to mathmod (merged as")
    expect(body.output).toContain("- add-negate-function: Add negate() to mathops (merged as")
    const task1 = await Bun.file(join(h.root, "docs", "plans", "0001-add-math-module", "tasks", "0101-add-math-functions.md")).text()
    const task2 = await Bun.file(join(h.root, "docs", "plans", "0001-add-math-module", "tasks", "0102-add-negate-function.md")).text()
    expect(task1).toContain("status: done")
    expect(task1).toMatch(/merged_as: "[0-9a-f]{40}"/)
    expect(task2).toContain("status: done")
    expect(task2).toMatch(/merged_as: "[0-9a-f]{40}"/)
    const board = await Bun.file(join(h.root, "docs", "plans", "STATUS.md")).text()
    expect(board).toContain("✅ Complete")
    expect(board).toContain("| 2/2 |")
    const planStatus = await Bun.file(join(h.root, "docs", "plans", "0001-add-math-module", "STATUS.md")).text()
    expect(planStatus).toContain("## Factory runs")
    const statusOut = await sh(h.root, "git status --porcelain")
    expect(statusOut.output.trim()).toBe("")
    const branchOut = await sh(h.root, "git branch --list 'plan/*' 'makina/*'")
    expect(branchOut.output.trim()).toBe("")
    const worktreeCount = await sh(h.root, "git worktree list --porcelain | grep -c '^worktree '")
    expect(worktreeCount.output.trim()).toBe("1")
    const state = JSON.parse(await Bun.file(join(h.root, ".makina", "factory", "0001-add-math-module", "state.json")).text())
    expect(state.phase).toBe("landed")
    const modelsFor = (fragment: string) => h.api.created.filter((entry) => entry.title.includes(fragment)).map((entry) => entry.model)
    expect(modelsFor("] develop")).toEqual([
      { providerID: "test", id: "dev-model" },
      { providerID: "test", id: "dev-model" },
    ])
    expect(modelsFor("] review")).toEqual([
      { providerID: "test", id: "rev-model" },
      { providerID: "test", id: "rev-model" },
    ])
    expect(modelsFor("] integration round")).toEqual([{ providerID: "test", id: "arch-model" }])
  }, 180_000)

  test("gate failure: output returned to the developer, retry passes", async () => {
    const h = await harness("gatefail", "bun run checks/verify-mathmod.ts && test -f .gate-magic", {
      develop: async ({ session, prompt }) => {
        const reply = await devWork(session, prompt)
        if (session.promptCount >= 2) await writeFile(join(session.directory, ".gate-magic"), "ok")
        return reply
      },
      review: ACCEPT,
      integration: ACCEPT,
    })
    const report = await h.run()

    expect(report).toStartWith("completed:")
    const briefing = h.api.sent.find((entry) => entry.prompt.includes("The prior attempt did not pass"))
    expect(briefing).toBeDefined()
    expect(briefing!.prompt).toContain("gate 'unit'")
    expect(briefing!.prompt).toContain("exit 1")
  }, 180_000)

  test("review: malformed verdict retried once free, reject sends findings back, then accept", async () => {
    const h = await harness("review", "bun run checks/verify-mathmod.ts", {
      develop: DEVELOP,
      review: ({ session }) => {
        const isTask1 = session.title.includes("review add-math-functions")
        const replyIndex = session.replies.length
        if (isTask1 && replyIndex === 0) return "Looks good to me, ship it."
        if (isTask1 && replyIndex === 1) {
          return verdictReply("REJECT", [{ title: "add() lacks a usage comment", severity: "major", file: "src/mathmod.ts:4", fix: "add a comment" }])
        }
        return verdictReply("ACCEPT")
      },
      integration: ACCEPT,
    })
    const report = await h.run()

    expect(report).toStartWith("completed:")
    expect(h.api.sent.some((entry) => entry.prompt.includes("was not a valid verdict"))).toBe(true)
    const checklist = h.api.sent.find((entry) => entry.prompt.includes("Reviewer notes:"))
    expect(checklist).toBeDefined()
    expect(checklist!.prompt).toContain("add() lacks a usage comment")
    const gate = await sh(h.root, "bun run checks/verify-mathmod.ts")
    expect(gate.code).toBe(0)
  }, 180_000)

  test("review cap exhaustion: one reviewer edit pass, then land", async () => {
    const h = await harness("editpass", "bun run checks/verify-mathmod.ts", {
      develop: DEVELOP,
      review: ({ session }) =>
        session.title.includes("review add-math-functions")
          ? verdictReply("REJECT", [{ title: "style gripe", severity: "minor", file: "src/mathmod.ts:1" }])
          : verdictReply("ACCEPT"),
      fix: () => "Applied the fixes; Done when passes: exit 0.",
      integration: ACCEPT,
    })
    const report = await h.run()

    expect(report).toStartWith("completed:")
    expect(h.api.sent.some((entry) => entry.prompt.includes("one edit pass"))).toBe(true)
    expect(h.api.created.filter((entry) => entry.title.includes("] fix")).map((entry) => entry.model)).toEqual([
      { providerID: "test", id: "rev-model" },
    ])
  }, 180_000)

  test("integration review: reject round 1, fix pass commits, accept round 2", async () => {
    const h = await harness("integration", "bun run checks/verify-mathmod.ts", {
      develop: DEVELOP,
      review: ACCEPT,
      integration: ({ session }) =>
        session.title.includes("integration round 1")
          ? verdictReply("REJECT", [{ title: "docs do not mention INV-1", severity: "major", file: "README.md" }])
          : verdictReply("ACCEPT"),
      integrationFix: async ({ session }) => {
        await writeFile(join(session.directory, "docs", "inv1-note.md"), "INV-1 is proven by checks/verify-mathmod.ts.\n")
        return "Fixed; the host commits. Gates re-run: exit 0."
      },
    })
    const report = await h.run()

    expect(report).toStartWith("completed:")
    expect(report).toContain("integration review closed after 2 round(s)")
    expect(h.api.created.filter((entry) => entry.title.includes("integration fix")).map((entry) => entry.model)).toEqual([
      { providerID: "test", id: "arch-model" },
    ])
    const note = await Bun.file(join(h.root, "docs", "inv1-note.md")).text()
    expect(note).toContain("INV-1")
    const log = await sh(h.root, "git log --format='%s' --diff-filter=A -- docs/inv1-note.md")
    expect(log.output).toContain("chore: land plan 0001-add-math-module")
  }, 180_000)

  test("unset roles inherit the invoking session's model — no session is ever model-less", async () => {
    const h = await harness(
      "fallback",
      "bun run checks/verify-mathmod.ts",
      { develop: DEVELOP, review: ACCEPT, integration: ACCEPT },
      {
        configText: `base_branch = "main"\nconcurrency = 1\n\n[[gates]]\nname = "unit"\ncommand = "bun run checks/verify-mathmod.ts"\n`,
        invokingModel: "test/inherited-model",
      },
    )
    const report = await h.run()

    expect(report).toStartWith("completed:")
    expect(h.api.created.length).toBeGreaterThan(0)
    // Every spawned session — develop, review, integration — carries the
    // invoking session's model, because the host would otherwise resolve a
    // model-less session to an arbitrary catalog default.
    for (const entry of h.api.created) {
      expect(entry.model).toEqual({ providerID: "test", id: "inherited-model" })
    }
  }, 180_000)

  test("refuses to run when a role has neither a config model nor an invoking model", async () => {
    const h = await harness(
      "nomodel",
      "bun run checks/verify-mathmod.ts",
      { develop: DEVELOP, review: ACCEPT, integration: ACCEPT },
      { configText: `base_branch = "main"\nconcurrency = 1\n\n[[gates]]\nname = "unit"\ncommand = "bun run checks/verify-mathmod.ts"\n` },
    )
    const report = await h.run()

    expect(report).toStartWith("refused: no model for the developer, reviewer, architect role(s)")
    expect(report).toContain("select a model in the invoking session")
    expect(report).toContain("arbitrary catalog default")
    // No session was spawned, no note was sent, and nothing landed.
    expect(h.api.created).toEqual([])
    expect(h.notes).toEqual([])
    expect(h.logs.filter((line) => line.includes("subagent started"))).toEqual([])
    const log = await sh(h.root, "git log --oneline")
    expect(log.output.trim().split("\n")).toHaveLength(1)
  }, 180_000)
})

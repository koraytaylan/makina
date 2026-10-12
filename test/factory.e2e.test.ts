/**
 * Mock-model end-to-end tests for the factory FSM. The SessionApi seam is
 * faked with scripted conversations: with no [models] configured, every
 * packet — develop, review relay, fixes, integration — lands in the invoking
 * session's conversation; with [models] configured, the factory spawns
 * per-role subagent sessions and the packets land there instead. Replies are
 * dispatched by packet content. Every host-side behavior — git repo,
 * worktrees, gates, frontmatter, merges, landing, roll-up, purge — runs for
 * real. No model calls, no OpenCode server, no runtimes beyond bun itself:
 * the proof commands are `bun run checks/verify-*.ts` scripts shipped in the
 * fixture repo.
 */
import { afterEach, describe, expect, test } from "bun:test"
import { mkdir, rm, stat, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { execFile } from "node:child_process"
import type { FactoryConfig } from "../src/types.ts"
import { parseFactoryConfig } from "../src/config.ts"
import { runFactory, type FactoryDeps } from "../src/factory.ts"
import { loadPlan } from "../src/plan.ts"
import type { SessionApi } from "../src/sessions.ts"

let roots: string[] = []

afterEach(async () => {
  for (const root of roots) await rm(root, { recursive: true, force: true })
  roots = []
})

const pathExists = (path: string): Promise<boolean> => stat(path).then(() => true, () => false)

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
/** Two independent tasks — a plan shape that lets workers run in parallel. */
const TASK_0102_INDEPENDENT = TASK_0102.replace("depends_on: [add-math-functions]", "depends_on: []")

const PLAN_ARCHITECTURE =
  "# Architecture\n\n## Invariants\n\n| id | invariant | guards | enforced at |\n|---|---|---|---|\n| INV-1 | mathmod functions return correct integers | `export function add(`, `export function multiply(` | checks/verify-mathmod.ts |\n| INV-2 | mathops negate returns the negation | `export function negate(` | checks/verify-mathops.ts |\n\n## State\n\nNone — nothing.\n\n## Untrusted inputs\n\nNone — nothing.\n"

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

/** All three roles configured: every work turn delegates to a role subagent. */
const MODELS_ALL = `base_branch = "main"\nconcurrency = 1\n\n[models]\nspawn = true\ndeveloper = "test/dev-model"\nreviewer = "test/rev-model"\narchitect = "test/arch-model"\n\n[[gates]]\nname = "unit"\ncommand = "bun run checks/verify-mathmod.ts"\n`

/** One role configured: the reviewer delegates, the rest stay in the conversation. */
const MODELS_REVIEWER_ONLY = `base_branch = "main"\nconcurrency = 1\n\n[models]\nspawn = true\nreviewer = "test/rev-model"\n\n[[gates]]\nname = "unit"\ncommand = "bun run checks/verify-mathmod.ts"\n`

type Kind = "develop" | "review" | "fix" | "resolve" | "integration" | "integrationFix"

/** Everything a scripted handler learns about the packet it answers. */
interface Scripted {
  kind: Kind
  prompt: string
  /** The task file the packet belongs to (verdict retries inherit the last one). */
  task: string
  /** 1-based ordinal of packets of this kind for this task (verdict retries count). */
  ordinal: number
}

type ScriptHandler = (input: Scripted) => Promise<string> | string

interface Script {
  develop?: ScriptHandler
  review?: ScriptHandler
  fix?: ScriptHandler
  resolve?: ScriptHandler
  integration?: ScriptHandler
  integrationFix?: ScriptHandler
}

/** One scripted conversation: the invoking session or a spawned role subagent. */
interface FakeSession {
  id: string
  title: string
  directory: string
  turns: Array<{ role: "user" | "assistant"; text: string }>
  prompts: string[]
  counts: Map<string, number>
  lastKind: Kind
  lastTask: string
  inFlight: number
}

class FakeApi implements SessionApi {
  /** Every packet submitted, in order, across every session. */
  readonly prompts: string[] = []
  /** Session creations: title, model, directory, permissions. */
  readonly created: Array<Record<string, unknown>> = []
  /** Session IDs the factory removed. */
  readonly removed: string[] = []
  /** Overlap detector: no conversation may answer two prompts at once. */
  maxInFlight = 0
  /** Role subagents run their own conversations — they may overlap. */
  maxConcurrentSessions = 0

  private sessions = new Map<string, FakeSession>()

  constructor(private script: Script) {
    this.session("fake-parent", "invoking session", "")
  }

  private session(id: string, title: string, directory: string): FakeSession {
    const record: FakeSession = { id, title, directory, turns: [], prompts: [], counts: new Map(), lastKind: "develop", lastTask: "", inFlight: 0 }
    this.sessions.set(id, record)
    return record
  }

  /** The packets one session received — e.g. what the invoking chat saw. */
  promptsOf(sessionID: string): string[] {
    return this.sessions.get(sessionID)?.prompts ?? []
  }

  async create(input?: Record<string, unknown>): Promise<{ id: string }> {
    const record = input ?? {}
    const id = `child-${this.created.length + 1}`
    this.created.push(record)
    const location = record.location as { directory?: string } | undefined
    this.session(id, String(record.title ?? ""), location?.directory ?? "")
    return { id }
  }

  async remove(input: { sessionID: string }): Promise<void> {
    this.removed.push(input.sessionID)
    this.sessions.delete(input.sessionID)
  }

  async get(): Promise<Record<string, unknown>> {
    return { id: "fake-parent" }
  }

  private dispatch(session: FakeSession, prompt: string): { kind: Kind; handler: ScriptHandler | undefined } {
    // The verdict retry answers whichever review asked for it in this session.
    if (prompt.includes("was not a valid verdict")) {
      return { kind: session.lastKind, handler: this.script[session.lastKind] }
    }
    if (prompt.includes("Integration review round")) return { kind: "integrationFix", handler: this.script.integrationFix }
    if (prompt.includes("You are the factory integration review") || prompt.includes("You are the integration reviewer")) {
      return { kind: "integration", handler: this.script.integration }
    }
    if (prompt.includes("one edit pass")) return { kind: "fix", handler: this.script.fix }
    if (prompt.includes("Resolve the conflict markers")) return { kind: "resolve", handler: this.script.resolve }
    if (prompt.includes("factory review stage") || prompt.includes("You are the factory reviewer")) {
      return { kind: "review", handler: this.script.review }
    }
    if (prompt.includes("You are the factory developer") || prompt.includes("The prior attempt did not pass")) {
      return { kind: "develop", handler: this.script.develop }
    }
    return { kind: "develop", handler: undefined }
  }

  async prompt(input: Record<string, unknown>): Promise<unknown> {
    const session = this.sessions.get(String(input.sessionID))
    if (!session) throw new Error(`prompt to unknown session: ${String(input.sessionID)}`)
    session.inFlight++
    this.maxInFlight = Math.max(this.maxInFlight, session.inFlight)
    this.maxConcurrentSessions = Math.max(this.maxConcurrentSessions, [...this.sessions.values()].filter((s) => s.inFlight > 0).length)
    try {
      const text = String(input.text ?? "")
      this.prompts.push(text)
      session.prompts.push(text)
      session.turns.push({ role: "user", text })
      const { kind, handler } = this.dispatch(session, text)
      const task = /# Task (010\d-\S+)/.exec(text)?.[1] ?? session.lastTask
      if (!text.includes("was not a valid verdict")) {
        session.lastKind = kind
        session.lastTask = task
      }
      const key = `${kind}:${task}`
      const ordinal = (session.counts.get(key) ?? 0) + 1
      session.counts.set(key, ordinal)
      const reply = (await handler?.({ kind, prompt: text, task, ordinal })) ?? "OK"
      session.turns.push({ role: "assistant", text: reply })
      return {}
    } finally {
      session.inFlight--
    }
  }

  async wait(): Promise<unknown> {
    return undefined
  }

  async context(input: { sessionID: string }): Promise<readonly unknown[]> {
    const session = this.sessions.get(input.sessionID)
    if (!session) throw new Error(`context of unknown session: ${input.sessionID}`)
    return session.turns.map((turn, index) => ({
      type: turn.role,
      id: `msg-${index}`,
      content: [{ type: "text", text: turn.text }],
    }))
  }
}

async function buildRepo(name: string, gateCommand: string, options: { independent?: boolean } = {}): Promise<string> {
  const root = join(tmpdir(), `makina-e2e-${name}-${Math.random().toString(36).slice(2)}`)
  roots.push(root)
  const planDir = join(root, "docs", "plans", "0001-add-math-module")
  await mkdir(join(planDir, "tasks"), { recursive: true })
  await mkdir(join(root, ".makina"), { recursive: true })
  await mkdir(join(root, "checks"), { recursive: true })
  await writeFile(join(root, "README.md"), "# mathmod\n\n## Quality gates\n\n- `bun run checks/verify-mathmod.ts` must pass (exit 0).\n")
  await writeFile(
    join(root, ".makina", "factory.toml"),
    `base_branch = "main"\nconcurrency = 1\n\n[[gates]]\nname = "unit"\ncommand = "${gateCommand}"\n`,
  )
  await writeFile(join(root, "checks", "verify-mathmod.ts"), VERIFY_MATHMOD)
  await writeFile(join(root, "checks", "verify-mathops.ts"), VERIFY_MATHOPS)
  await writeFile(join(root, "docs", "plans", "STATUS.md"), "# Plans — roll-up board\n\n| Plan | Title | Status | Tasks | Outcome | Status doc |\n|---|---|---|---|---|---|\n| 0001 | Add math | 📋 Planned | 0/2 | outcome | [status](0001-add-math-module/STATUS.md) |\n")
  await writeFile(join(planDir, "PLAN.md"), "# Add a math module\n")
  await writeFile(join(planDir, "ARCHITECTURE.md"), PLAN_ARCHITECTURE)
  await writeFile(join(planDir, "STATUS.md"), "---\nstatus: todo\n---\n# Plan 0001 — status\n")
  await writeFile(join(planDir, "tasks", "0101-add-math-functions.md"), TASK_0101)
  await writeFile(join(planDir, "tasks", "0102-add-negate-function.md"), options.independent ? TASK_0102_INDEPENDENT : TASK_0102)
  await sh(root, "git init -q -b main && git config user.email t@e.invalid && git config user.name test && git add -A && git commit -qm 'chore: test repo with mathmod plan'")
  return root
}

interface Harness {
  root: string
  api: FakeApi
  config: FactoryConfig
  logs: string[]
  run: () => Promise<string>
}

async function harness(name: string, gateCommand: string, script: Script, options: { configText?: string; independent?: boolean; modelExists?: FactoryDeps["modelExists"] } = {}): Promise<Harness> {
  const root = await buildRepo(name, gateCommand, { independent: options.independent })
  if (options.configText !== undefined) {
    await writeFile(join(root, ".makina", "factory.toml"), options.configText)
  }
  const api = new FakeApi(script)
  const logs: string[] = []
  const config: FactoryConfig = parseFactoryConfig(await Bun.file(join(root, ".makina", "factory.toml")).text())
  const plan = await loadPlan(join(root, "docs", "plans", "0001-add-math-module"))
  plan.relPath = join("docs", "plans", "0001-add-math-module")
  return {
    root,
    api,
    config,
    logs,
    run: () =>
      runFactory({
        api,
        root,
        plan,
        config,
        invokingSessionID: "fake-parent",
        log: (text) => logs.push(text),
        modelExists: options.modelExists,
      }),
  }
}

/** The checkout a packet names — the conversation's worker needs it in text. */
function checkoutOf(prompt: string): string {
  return /task worktree: (\S+)/.exec(prompt)?.[1] ?? /checkout: (\S+)/.exec(prompt)?.[1] ?? ""
}

/** The scripted "developer": writes the task's real implementation files. */
async function devWork(prompt: string): Promise<string> {
  const worktree = checkoutOf(prompt)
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

const DEVELOP: ScriptHandler = async ({ prompt }) => devWork(prompt)
const ACCEPT: ScriptHandler = () => verdictReply("ACCEPT")

describe("factory FSM (mock model, in-thread)", () => {
  test("happy path: both tasks land, roll-up updated, plan purged — all in one conversation", async () => {
    const h = await harness("happy", "bun run checks/verify-mathmod.ts", { develop: DEVELOP, review: ACCEPT, integration: ACCEPT })
    const report = await h.run()

    expect(report).toStartWith("completed: plan 0001-add-math-module — 2/2 task(s) landed")
    expect(report).toContain("integration review closed after 1 round(s)")
    // The factory spawns nothing: every packet went to the invoking session.
    expect(h.api.created).toEqual([])
    // The packets the conversation saw: develop and review per task, one integration.
    expect(h.api.prompts.filter((text) => text.includes("You are the factory developer"))).toHaveLength(2)
    expect(h.api.prompts.filter((text) => text.includes("factory review stage"))).toHaveLength(2)
    expect(h.api.prompts.filter((text) => text.includes("fresh read-only `explore` subagent"))).toHaveLength(3)
    // Model turns never overlap — one conversation answers one prompt at a time.
    expect(h.api.maxInFlight).toBe(1)
    // The run evolves in the server log too.
    expect(h.logs).toContain("task add-math-functions: developing in the invoking session — Add math functions to mathmod")
    expect(h.logs).toContain("task add-math-functions: review round 1 — a fresh read-only subagent judges the diff")
    expect(h.logs).toContain("Factory 0001-add-math-module: all runnable tasks landed; starting integration gates and review.")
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
    // Completion is stamped in the plan's own STATUS.md as well as the board.
    expect(planStatus).toContain("status: completed")
    const statusOut = await sh(h.root, "git status --porcelain")
    expect(statusOut.output.trim()).toBe("")
    const branchOut = await sh(h.root, "git branch --list 'plan/*' 'makina/*'")
    expect(branchOut.output.trim()).toBe("")
    const worktreeCount = await sh(h.root, "git worktree list --porcelain | grep -c '^worktree '")
    expect(worktreeCount.output.trim()).toBe("1")
    const state = JSON.parse(await Bun.file(join(h.root, ".makina", "factory", "0001-add-math-module", "state.json")).text())
    expect(state.phase).toBe("landed")
  }, 180_000)

  test("gate failure: output returned to the developer, retry passes", async () => {
    const h = await harness("gatefail", "bun run checks/verify-mathmod.ts && test -f .gate-magic", {
      develop: async ({ prompt }) => {
        if (prompt.includes("The prior attempt did not pass")) {
          // The gate briefing: make the gate pass and answer as the developer.
          await writeFile(join(checkoutOf(prompt), ".gate-magic"), "ok")
          return "Fixed the gate failure."
        }
        return devWork(prompt)
      },
      review: ACCEPT,
      integration: ACCEPT,
    })
    const report = await h.run()

    expect(report).toStartWith("completed:")
    const briefing = h.api.prompts.find((text) => text.includes("The prior attempt did not pass"))
    expect(briefing).toBeDefined()
    expect(briefing).toContain("gate 'unit'")
    expect(briefing).toContain("exit 1")
    // The feedback packet still names the worktree: the conversation works there.
    expect(briefing).toContain(".makina/factory/0001-add-math-module/wt/")
  }, 180_000)

  test("review: malformed verdict retried once free, reject sends findings back, then accept", async () => {
    const h = await harness("review", "bun run checks/verify-mathmod.ts", {
      develop: DEVELOP,
      review: ({ task, ordinal }) => {
        if (task === "0101-add-math-functions" && ordinal === 1) return "Looks good to me, ship it."
        if (task === "0101-add-math-functions" && ordinal === 2) {
          return verdictReply("REJECT", [{ title: "add() lacks a usage comment", severity: "major", file: "src/mathmod.ts:4", fix: "add a comment" }])
        }
        return verdictReply("ACCEPT")
      },
      integration: ACCEPT,
    })
    const report = await h.run()

    expect(report).toStartWith("completed:")
    expect(h.api.prompts.some((text) => text.includes("was not a valid verdict"))).toBe(true)
    const checklist = h.api.prompts.find((text) => text.includes("Reviewer notes:"))
    expect(checklist).toBeDefined()
    expect(checklist).toContain("add() lacks a usage comment")
    const gate = await sh(h.root, "bun run checks/verify-mathmod.ts")
    expect(gate.code).toBe(0)
  }, 180_000)

  test("review cap exhaustion: one reviewer edit pass, then land", async () => {
    const h = await harness("editpass", "bun run checks/verify-mathmod.ts", {
      develop: DEVELOP,
      review: ({ task }) =>
        task === "0101-add-math-functions"
          ? verdictReply("REJECT", [{ title: "style gripe", severity: "minor", file: "src/mathmod.ts:1" }])
          : verdictReply("ACCEPT"),
      fix: ({ prompt }) => `Applied the fixes in ${checkoutOf(prompt)}; Done when passes: exit 0.`,
      integration: ACCEPT,
    })
    const report = await h.run()

    expect(report).toStartWith("completed:")
    const editPass = h.api.prompts.find((text) => text.includes("one edit pass"))
    expect(editPass).toBeDefined()
    expect(editPass).toContain(".makina/factory/0001-add-math-module/wt/")
    expect(h.api.created).toEqual([])
  }, 180_000)

  test("integration review: reject round 1, fix pass commits, accept round 2", async () => {
    const h = await harness("integration", "bun run checks/verify-mathmod.ts", {
      develop: DEVELOP,
      review: ACCEPT,
      integration: ({ ordinal }) =>
        ordinal === 1
          ? verdictReply("REJECT", [{ title: "docs do not mention INV-1", severity: "major", file: "README.md" }])
          : verdictReply("ACCEPT"),
      integrationFix: async ({ prompt }) => {
        const worktree = checkoutOf(prompt)
        await writeFile(join(worktree, "docs", "inv1-note.md"), "INV-1 is proven by checks/verify-mathmod.ts.\n")
        return "Fixed; the host commits. Gates re-run: exit 0."
      },
    })
    const report = await h.run()

    expect(report).toStartWith("completed:")
    expect(report).toContain("integration review closed after 2 round(s)")
    const note = await Bun.file(join(h.root, "docs", "inv1-note.md")).text()
    expect(note).toContain("INV-1")
    const log = await sh(h.root, "git log --format='%s' --diff-filter=A -- docs/inv1-note.md")
    expect(log.output).toContain("chore: land plan 0001-add-math-module")
    expect(h.api.created).toEqual([])
  }, 180_000)

  test("parallel tasks still answer one prompt at a time: turns never overlap", async () => {
    const h = await harness(
      "parallel",
      "true",
      { develop: DEVELOP, review: ACCEPT, integration: ACCEPT },
      {
        independent: true,
        configText: `base_branch = "main"\nconcurrency = 2\n`,
      },
    )
    const report = await h.run()

    expect(report).toStartWith("completed:")
    expect(h.api.maxInFlight).toBe(1)
    expect(h.api.created).toEqual([])
    const gate = await sh(h.root, "bun run checks/verify-mathmod.ts")
    expect(gate.code).toBe(0)
    const mathops = await sh(h.root, "bun run checks/verify-mathops.ts")
    expect(mathops.code).toBe(0)
  }, 180_000)

  test("per-role models: work turns run in role subagents on the configured models", async () => {
    const h = await harness("models", "bun run checks/verify-mathmod.ts", { develop: DEVELOP, review: ACCEPT, integration: ACCEPT }, { configText: MODELS_ALL })
    const report = await h.run()

    expect(report).toStartWith("completed: plan 0001-add-math-module — 2/2 task(s) landed")
    // One developer and one reviewer subagent per task, plus the integration reviewer.
    expect(h.api.created).toHaveLength(5)
    const modelsFor = (title: string) => h.api.created.filter((entry) => String(entry.title).includes(title)).map((entry) => entry.model)
    expect(modelsFor("] develop")).toEqual([
      { providerID: "test", id: "dev-model" },
      { providerID: "test", id: "dev-model" },
    ])
    expect(modelsFor("] review")).toEqual([
      { providerID: "test", id: "rev-model" },
      { providerID: "test", id: "rev-model" },
    ])
    expect(modelsFor("] integration round")).toEqual([{ providerID: "test", id: "arch-model" }])
    // The subagents are parented to the invoking session and work in the task worktree.
    const dev = h.api.created.find((entry) => String(entry.title).includes("develop add-math-functions"))
    expect(dev).toMatchObject({ parentID: "fake-parent", agent: "build" })
    expect(String((dev?.location as { directory?: string } | undefined)?.directory)).toContain(join(".makina", "factory", "0001-add-math-module", "wt", "add-math-functions"))
    // The subagents received the brief packets, not the conversation wrappers.
    expect(h.api.prompts.some((text) => text.includes("running as an isolated subagent"))).toBe(true)
    expect(h.api.prompts.some((text) => text.includes("spawn a fresh read-only `explore` subagent"))).toBe(false)
    // Orchestration only: the invoking conversation received no packets.
    expect(h.api.promptsOf("fake-parent")).toEqual([])
    // Every subagent was removed.
    expect(h.api.removed).toHaveLength(5)
    const gate = await sh(h.root, "bun run checks/verify-mathmod.ts")
    expect(gate.code).toBe(0)
    const state = JSON.parse(await Bun.file(join(h.root, ".makina", "factory", "0001-add-math-module", "state.json")).text())
    expect(state.phase).toBe("landed")
  }, 180_000)

  test("one role configured: that role delegates, the others stay in the conversation", async () => {
    const h = await harness("partial-models", "bun run checks/verify-mathmod.ts", { develop: DEVELOP, review: ACCEPT, integration: ACCEPT }, { configText: MODELS_REVIEWER_ONLY })
    const report = await h.run()

    expect(report).toStartWith("completed:")
    // Only reviewer subagents spawn, on the reviewer model.
    expect(h.api.created).toHaveLength(2)
    expect(h.api.created.map((entry) => entry.model)).toEqual([
      { providerID: "test", id: "rev-model" },
      { providerID: "test", id: "rev-model" },
    ])
    expect(h.api.removed).toHaveLength(2)
    // Develop and integration stayed in the invoking conversation; review did not.
    const invoking = h.api.promptsOf("fake-parent")
    expect(invoking.filter((text) => text.includes("You are the factory developer"))).toHaveLength(2)
    expect(invoking.filter((text) => text.includes("factory review stage"))).toHaveLength(0)
    expect(invoking.filter((text) => text.includes("You are the factory integration review"))).toHaveLength(1)
    const gate = await sh(h.root, "bun run checks/verify-mathmod.ts")
    expect(gate.code).toBe(0)
  }, 180_000)

  test("a configured role model missing from the catalog refuses the run — never substitutes", async () => {
    const h = await harness(
      "missing-model",
      "bun run checks/verify-mathmod.ts",
      { develop: DEVELOP, review: ACCEPT, integration: ACCEPT },
      {
        configText: MODELS_REVIEWER_ONLY,
        modelExists: async (ref) => ref.providerID !== "test" || ref.id !== "rev-model",
      },
    )
    const report = await h.run()

    expect(report).toStartWith("refused:")
    expect(report).toContain('models.reviewer = "test/rev-model" is not an available model')
    // Nothing was ever spawned: no session, no prompt, no substitution.
    expect(h.api.created).toHaveLength(0)
    expect(h.api.promptsOf("fake-parent")).toHaveLength(0)
  }, 180_000)

  test("a configured role model missing from the catalog refuses the run — never substitutes, positive control", async () => {
    const h = await harness(
      "present-model",
      "bun run checks/verify-mathmod.ts",
      { develop: DEVELOP, review: ACCEPT, integration: ACCEPT },
      { configText: MODELS_REVIEWER_ONLY, modelExists: async () => true },
    )
    const report = await h.run()
    expect(report).toStartWith("completed:")
    expect(h.api.created.length).toBeGreaterThan(0)
  }, 180_000)

  test("role subagents work in parallel; no conversation overlaps", async () => {
    const h = await harness(
      "parallel-models",
      "true",
      {
        develop: async ({ prompt }) => {
          await sleep(150)
          return devWork(prompt)
        },
        review: ACCEPT,
        integration: ACCEPT,
      },
      {
        independent: true,
        configText: `base_branch = "main"\nconcurrency = 2\n\n[models]\nspawn = true\ndeveloper = "test/dev-model"\nreviewer = "test/rev-model"\narchitect = "test/arch-model"\n`,
      },
    )
    const report = await h.run()

    expect(report).toStartWith("completed:")
    // Two subagents were in flight at the same time...
    expect(h.api.maxConcurrentSessions).toBeGreaterThanOrEqual(2)
    // ...but no single conversation ever answered two prompts at once.
    expect(h.api.maxInFlight).toBe(1)
    const gate = await sh(h.root, "bun run checks/verify-mathmod.ts")
    expect(gate.code).toBe(0)
  }, 180_000)
})

/**
 * A plan whose PLAN.md declares a sibling dependency: the factory may not
 * start until that dependency is completed in both its own STATUS.md and the
 * roll-up board.
 */
async function dependencyHarness(name: string, dependency: string | undefined): Promise<Harness> {
  const root = join(tmpdir(), `makina-dep-${name}-${Math.random().toString(36).slice(2)}`)
  roots.push(root)
  const planDir = join(root, "docs", "plans", "0001-add-math-module")
  await mkdir(join(planDir, "tasks"), { recursive: true })
  await mkdir(join(root, ".makina"), { recursive: true })
  await mkdir(join(root, "checks"), { recursive: true })
  await writeFile(join(root, "README.md"), "# mathmod\n\n## Quality gates\n\n- `bun run checks/verify-mathmod.ts` must pass (exit 0).\n")
  await writeFile(join(root, ".makina", "factory.toml"), `base_branch = "main"\nconcurrency = 1\n\n[[gates]]\nname = "unit"\ncommand = "bun run checks/verify-mathmod.ts"\n`)
  await writeFile(join(root, "checks", "verify-mathmod.ts"), VERIFY_MATHMOD)
  await writeFile(join(root, "checks", "verify-mathops.ts"), VERIFY_MATHOPS)
  const baseRow = dependency === "0002-base" ? "| 0002 | Base | ✅ Complete | 1/1 | ok | [status](0002-base/STATUS.md) |\n" : ""
  await writeFile(join(root, "docs", "plans", "STATUS.md"), `# Plans — roll-up board\n\n| Plan | Title | Status | Tasks | Outcome | Status doc |\n|---|---|---|---|---|---|\n| 0001 | Add math | 📋 Planned | 0/2 | outcome | [status](0001-add-math-module/STATUS.md) |\n${baseRow}`)
  const frontmatter = dependency === undefined ? "" : `---\nobjective: add a math module\ndepends_on: [${dependency}]\nstatus: todo\n---\n`
  await writeFile(join(planDir, "PLAN.md"), `${frontmatter}# Add a math module\n`)
  await writeFile(join(planDir, "ARCHITECTURE.md"), PLAN_ARCHITECTURE)
  await writeFile(join(planDir, "STATUS.md"), "---\nstatus: todo\n---\n# Plan 0001 — status\n")
  await writeFile(join(planDir, "tasks", "0101-add-math-functions.md"), TASK_0101)
  await writeFile(join(planDir, "tasks", "0102-add-negate-function.md"), TASK_0102_INDEPENDENT)
  if (dependency === "0002-base") {
    const base = join(root, "docs", "plans", "0002-base")
    await mkdir(join(base, "tasks"), { recursive: true })
    await writeFile(join(base, "STATUS.md"), "---\nstatus: completed\n---\n# Plan 0002 — base\n")
  }
  await sh(root, "git init -q -b main && git config user.email t@e.invalid && git config user.name test && git add -A && git commit -qm 'chore: test repo with a dependent plan'")
  const api = new FakeApi({ develop: DEVELOP, review: ACCEPT, integration: ACCEPT })
  const config: FactoryConfig = parseFactoryConfig(await Bun.file(join(root, ".makina", "factory.toml")).text())
  const plan = await loadPlan(planDir)
  plan.relPath = join("docs", "plans", "0001-add-math-module")
  return { root, api, config, logs: [], run: () => runFactory({ api, root, plan, config, invokingSessionID: "fake-parent", log: () => {} }) }
}

describe("plan-level dependency gating", () => {
  test("refuses to start when a declared dependency has no plan directory", async () => {
    const h = await dependencyHarness("missing", "0099-nope")
    const report = await h.run()
    expect(report).toStartWith("refused:")
    expect(report).toContain("depends on 0099-nope")
    expect(report).toContain("no plan directory at docs/plans/0099-nope")
    // Nothing ran and no worktree was created.
    expect(h.api.prompts).toHaveLength(0)
    expect(await pathExists(join(h.root, ".makina", "factory", "0001-add-math-module", "wt"))).toBe(false)
  }, 180_000)

  test("starts when the dependency is completed in both STATUS.md and the roll-up row", async () => {
    const h = await dependencyHarness("satisfied", "0002-base")
    const report = await h.run()
    expect(report).toStartWith("completed:")
    expect(h.api.prompts.filter((text) => text.includes("You are the factory developer"))).toHaveLength(2)
  }, 180_000)

  test("refuses when the two completion records disagree", async () => {
    const h = await dependencyHarness("unaligned", "0002-base")
    // Overwrite the roll-up row so the board says planned while STATUS.md says completed.
    await writeFile(join(h.root, "docs", "plans", "STATUS.md"), "# Plans — roll-up board\n\n| Plan | Title | Status | Tasks | Outcome | Status doc |\n|---|---|---|---|---|---|\n| 0001 | Add math | 📋 Planned | 0/2 | outcome | [status](0001-add-math-module/STATUS.md) |\n| 0002 | Base | 📋 Planned | 0/1 | pending | [status](0002-base/STATUS.md) |\n")
    const report = await h.run()
    expect(report).toStartWith("refused:")
    expect(report).toContain("0002-base is unaligned")
  }, 180_000)

  test("a plan without depended-on plans is unaffected", async () => {
    const h = await dependencyHarness("independent", undefined)
    const report = await h.run()
    expect(report).toStartWith("completed:")
  }, 180_000)
})
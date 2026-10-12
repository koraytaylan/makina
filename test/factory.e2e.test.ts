/**
 * Mock-model end-to-end tests for the factory FSM. The SessionApi seam is
 * faked with scripted "model" replies; every host-side behavior — git repo,
 * worktrees, gates, frontmatter, merges, landing, roll-up, purge — runs for
 * real. No model calls, no OpenCode server.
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

const ADD_ONLY = `"""A tiny integer math module."""


def add(a, b):
    """Return the sum of two integers."""
    return a + b
`
const ADD_MULTIPLY = `"""A tiny integer math module."""


def add(a, b):
    """Return the sum of two integers."""
    return a + b


def multiply(a, b):
    """Return the product of two integers."""
    return a * b
`
const TEST_ADD = `import sys
import unittest

sys.path.insert(0, "src")

from mathmod import add


class TestMathmod(unittest.TestCase):
    def test_add(self):
        self.assertEqual(add(2, 3), 5)
        self.assertEqual(add(-1, 1), 0)


if __name__ == "__main__":
    unittest.main()
`
const TEST_BOTH = TEST_ADD.replace(
  "from mathmod import add",
  "from mathmod import add, multiply",
).replace(
  `    def test_add(self):
        self.assertEqual(add(2, 3), 5)
        self.assertEqual(add(-1, 1), 0)`,
  `    def test_add(self):
        self.assertEqual(add(2, 3), 5)
        self.assertEqual(add(-1, 1), 0)

    def test_multiply(self):
        self.assertEqual(multiply(2, 3), 6)
        self.assertEqual(multiply(0, 5), 0)`,
)

const TASK_0101 = `---
id: add-add-function
title: "Add add() to mathmod"
workstream: "0001"
kind: task
depends_on: []
gated: false
touches:
  - src/mathmod.py
  - tests/test_mathmod.py
status: todo
merged_as: ""
---
# Add add() to mathmod

**Steps:**
1. Create \`src/mathmod.py\` defining \`add(a, b)\`.

- **Done when:** \`python3 tests/test_mathmod.py\` exits 0 proving \`add(2, 3) == 5\`. [INV-1]
`
const TASK_0102 = `---
id: add-multiply-function
title: "Add multiply() to mathmod"
workstream: "0001"
kind: task
depends_on: [add-add-function]
gated: false
touches:
  - src/mathmod.py
  - tests/test_mathmod.py
status: todo
merged_as: ""
---
# Add multiply() to mathmod

**Steps:**
1. Extend \`src/mathmod.py\` with \`multiply(a, b)\`.

- **Done when:** \`python3 tests/test_mathmod.py\` exits 0 with both tests passing. [INV-1]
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

  constructor(private script: Script) {}

  async create(input?: Record<string, unknown>): Promise<{ id: string }> {
    const id = `fake-${++this.counter}`
    const record = input ?? {}
    const location = record.location as { directory?: string } | undefined
    this.sessions.set(id, {
      id,
      title: String(record.title ?? ""),
      directory: location?.directory ?? "",
      promptCount: 0,
      prompts: [],
      replies: [],
    })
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
  await writeFile(join(root, "README.md"), "# mathmod\n\n## Quality gates\n\n- `python3 tests/test_mathmod.py` must pass (exit 0).\n")
  await writeFile(join(root, ".gitignore"), "__pycache__/\n*.pyc\n")
  await writeFile(
    join(root, ".makina", "factory.toml"),
    `base_branch = "main"\nconcurrency = 1\n\n[[gates]]\nname = "unit"\ncommand = "${gateCommand}"\n`,
  )
  await writeFile(join(root, "docs", "plans", "STATUS.md"), "# Plans — roll-up board\n\n| Plan | Title | Status | Tasks | Outcome | Status doc |\n|---|---|---|---|---|---|\n| 0001 | Add math | 📋 Planned | 0/2 | outcome | [status](0001-add-math-module/STATUS.md) |\n")
  await writeFile(join(planDir, "SCOPE.md"), "# Add a math module\n")
  await writeFile(
    join(planDir, "ARCHITECTURE.md"),
    "# Architecture\n\n## Invariants\n\n| id | invariant | guards | enforced at |\n|---|---|---|---|\n| INV-1 | functions correct | `def add(` | tests |\n\n## State\n\nNone — nothing.\n\n## Untrusted inputs\n\nNone — nothing.\n",
  )
  await writeFile(join(planDir, "STATUS.md"), "# Plan 0001 — status\n")
  await writeFile(join(planDir, "tasks", "0101-add-add-function.md"), TASK_0101)
  await writeFile(join(planDir, "tasks", "0102-add-multiply-function.md"), TASK_0102)
  await sh(root, "git init -q -b main && git config user.email t@e.invalid && git config user.name test && git add -A && git commit -qm 'chore: test repo with mathmod plan'")
  return root
}

interface Harness {
  root: string
  api: FakeApi
  config: FactoryConfig
  run: () => Promise<string>
}

async function harness(name: string, gateCommand: string, script: Script): Promise<Harness> {
  const root = await buildRepo(name, gateCommand)
  const api = new FakeApi(script)
  const config: FactoryConfig = parseFactoryConfig(await Bun.file(join(root, ".makina", "factory.toml")).text())
  const plan = await loadPlan(join(root, "docs", "plans", "0001-add-math-module"))
  plan.relPath = join("docs", "plans", "0001-add-math-module")
  return {
    root,
    api,
    config,
    run: () =>
      runFactory({
        api,
        permission: { rules: async () => undefined },
        root,
        plan,
        config,
        invokingSessionID: "fake-parent",
        log: () => {},
        note: () => {},
      }),
  }
}

/** The scripted "developer": writes the task's real implementation files. */
async function devWork(session: FakeSession, prompt: string): Promise<string> {
  const isTask1 = prompt.includes("# Task 0101-add-add-function")
  const worktree = session.directory
  await mkdir(join(worktree, "src"), { recursive: true })
  await mkdir(join(worktree, "tests"), { recursive: true })
  await writeFile(join(worktree, "src", "mathmod.py"), isTask1 ? ADD_ONLY : ADD_MULTIPLY)
  await writeFile(join(worktree, "tests", "test_mathmod.py"), isTask1 ? TEST_ADD : TEST_BOTH)
  return `Implemented. Ran the Done when: exit 0, all tests pass. Files changed: src/mathmod.py, tests/test_mathmod.py.`
}

function verdictReply(verdict: string, findings: Array<{ title: string; severity?: string; file?: string; fix?: string }> = []): string {
  return `\`\`\`json\n${JSON.stringify({ verdict, findings })}\n\`\`\``
}

const DEVELOP: ScriptHandler = async ({ session, prompt }) => devWork(session, prompt)
const ACCEPT: ScriptHandler = () => verdictReply("ACCEPT")

describe("factory FSM (mock model)", () => {
  test("happy path: both tasks land, roll-up updated, plan purged", async () => {
    const h = await harness("happy", "python3 tests/test_mathmod.py", { develop: DEVELOP, review: ACCEPT, integration: ACCEPT })
    const report = await h.run()

    expect(report).toStartWith("completed: plan 0001-add-math-module — 2/2 task(s) landed")
    expect(report).toContain("integration review closed after 1 round(s)")
    const gate = await sh(h.root, "python3 tests/test_mathmod.py")
    expect(gate.code).toBe(0)
    const log = await sh(h.root, "git log --format='%h %s'")
    expect(log.output).toContain("chore: land plan 0001-add-math-module")
    const body = await sh(h.root, "git log -1 --format=%B")
    expect(body.output).toContain("- add-add-function: Add add() to mathmod (merged as")
    expect(body.output).toContain("- add-multiply-function: Add multiply() to mathmod (merged as")
    const task1 = await Bun.file(join(h.root, "docs", "plans", "0001-add-math-module", "tasks", "0101-add-add-function.md")).text()
    const task2 = await Bun.file(join(h.root, "docs", "plans", "0001-add-math-module", "tasks", "0102-add-multiply-function.md")).text()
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
  }, 180_000)

  test("gate failure: output returned to the developer, retry passes", async () => {
    const h = await harness("gatefail", "python3 tests/test_mathmod.py && test -f .gate-magic", {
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
    const h = await harness("review", "python3 tests/test_mathmod.py", {
      develop: DEVELOP,
      review: ({ session }) => {
        const isTask1 = session.title.includes("review add-add-function")
        const replyIndex = session.replies.length
        if (isTask1 && replyIndex === 0) return "Looks good to me, ship it."
        if (isTask1 && replyIndex === 1) {
          return verdictReply("REJECT", [{ title: "add() lacks a usage comment", severity: "major", file: "src/mathmod.py:4", fix: "add a comment" }])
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
    const gate = await sh(h.root, "python3 tests/test_mathmod.py")
    expect(gate.code).toBe(0)
  }, 180_000)

  test("review cap exhaustion: one reviewer edit pass, then land", async () => {
    const h = await harness("editpass", "python3 tests/test_mathmod.py", {
      develop: DEVELOP,
      review: ({ session }) =>
        session.title.includes("review add-add-function")
          ? verdictReply("REJECT", [{ title: "style gripe", severity: "minor", file: "src/mathmod.py:1" }])
          : verdictReply("ACCEPT"),
      fix: () => "Applied the fixes; Done when passes: exit 0.",
      integration: ACCEPT,
    })
    const report = await h.run()

    expect(report).toStartWith("completed:")
    expect(h.api.sent.some((entry) => entry.prompt.includes("one edit pass"))).toBe(true)
  }, 180_000)

  test("integration review: reject round 1, fix pass commits, accept round 2", async () => {
    const h = await harness("integration", "python3 tests/test_mathmod.py", {
      develop: DEVELOP,
      review: ACCEPT,
      integration: ({ session }) =>
        session.title.includes("integration round 1")
          ? verdictReply("REJECT", [{ title: "docs do not mention INV-1", severity: "major", file: "README.md" }])
          : verdictReply("ACCEPT"),
      integrationFix: async ({ session }) => {
        await writeFile(join(session.directory, "docs", "inv1-note.md"), "INV-1 is proven by tests/test_mathmod.py.\n")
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
  }, 180_000)
})
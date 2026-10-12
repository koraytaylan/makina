import { afterEach, expect, test } from "bun:test"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { CommandDefinition } from "@opencode/plugin/promise/command"
import type { Context as PluginContext } from "@opencode/plugin/promise/plugin"
import { gitOk } from "../src/git.ts"
import { setupMakina } from "../src/plugin.ts"
import { REPORT_FRAME, type SessionApi } from "../src/sessions.ts"

const EXPECTED_ROLE_CHILDREN = 4
const REQUIRED_DELEGATE = /# Required delegate\n(developer|reviewer)/u
let root = ""

afterEach(async () => {
  if (root) await rm(root, { recursive: true, force: true })
})

/** Real Git fixture with one approved packet and a host-run proof. */
async function repository(): Promise<void> {
  root = await mkdtemp(join(tmpdir(), "makina-command-"))
  const plan = join(root, "docs/plans/0001-result")
  await mkdir(join(plan, "tasks"), { recursive: true })
  await mkdir(join(root, "src"))
  await mkdir(join(root, ".makina"))
  await writeFile(join(root, ".gitignore"), "/.makina/factory/\n")
  await writeFile(
    join(root, ".makina/factory.toml"),
    'base_branch = "main"\n[[gates]]\nname = "proof"\ncommand = "test -f src/result.ts"\n',
  )
  await writeFile(
    join(plan, "PLAN.md"),
    "---\nobjective: Create the result module\ndepends_on: []\nstatus: todo\n---\n# Result\n",
  )
  await writeFile(
    join(plan, "ARCHITECTURE.md"),
    "# Architecture\n\n## Invariants\n\nNone — no shared invariants.\n\n## State\n\nNone — no state.\n\n## Untrusted inputs\n\nNone — no input.\n",
  )
  await writeFile(join(plan, "STATUS.md"), "---\nstatus: todo\n---\nNot started\n")
  await writeFile(
    join(plan, "tasks/0101-result.md"),
    `---
id: result
title: Create result module
workstream: "0001"
kind: task
depends_on: []
gated: false
touches: [src/result.ts]
status: todo
merged_as: ""
---
# Create result module

**Steps:**
1. Create src/result.ts exporting result.

- **Done when:** \`test -f src/result.ts\` exits 0.
`,
  )
  await gitOk(root, ["init", "-q", "-b", "main"])
  await gitOk(root, ["config", "user.name", "Test"])
  await gitOk(root, ["config", "user.email", "test@example.com"])
  await gitOk(root, ["add", "."])
  await gitOk(root, ["commit", "-qm", "chore: fixture"])
}

class CommandSessions implements SessionApi {
  readonly children: Record<string, unknown>[] = []
  readonly notices: Record<string, unknown>[] = []
  readonly parentPrompts: string[] = []
  readonly interrupted: string[] = []
  failReport = false
  private readonly turns = new Map<string, unknown[]>()
  private readonly directories = new Map<string, string>()

  private reportUnavailable(): boolean {
    return this.failReport
  }

  create(input?: Record<string, unknown>): Promise<{ id: string }> {
    this.children.push(input ?? {})
    const id = `child-${this.children.length}`
    this.turns.set(id, [])
    this.directories.set(id, root)
    return Promise.resolve({ id })
  }

  get(input: { sessionID: string }): Promise<Record<string, unknown>> {
    return Promise.resolve({
      location: { directory: this.directories.get(input.sessionID) ?? root },
      model: { providerID: "test", id: "chosen" },
    })
  }

  move(input: { sessionID: string; directory: string }): Promise<unknown> {
    this.directories.set(input.sessionID, input.directory)
    return Promise.resolve(undefined)
  }

  remove(): Promise<void> {
    return Promise.reject(new Error("completed evidence must be retained"))
  }

  async prompt(input: Record<string, unknown>): Promise<unknown> {
    const sessionId = String(input.sessionID)
    const text = String(input.text)
    if (sessionId === "parent") {
      this.parentPrompts.push(text)
      if (this.reportUnavailable()) throw new Error("relay transport unavailable")
      return {}
    }
    const messages = this.turns.get(sessionId)
    if (!messages) throw new Error("unknown child")
    const creation = this.children.find((_entry, index) => `child-${index + 1}` === sessionId)
    if (!creation) throw new Error("missing child creation")
    const directory = this.directories.get(sessionId)
    if (!directory) throw new Error("missing effective child location")
    let reply = '{"verdict":"ACCEPT","findings":[]}'
    if (text.startsWith("You are the task orchestrator")) {
      reply = JSON.stringify({
        role: REQUIRED_DELEGATE.exec(text)?.[1],
        instructions: "Follow the packet.",
      })
    } else if (text.startsWith("You are the factory developer")) {
      await mkdir(join(directory, "src"), { recursive: true })
      await writeFile(join(directory, "src/result.ts"), "export const result = true\n")
      reply = "Created src/result.ts; test -f src/result.ts exits 0."
    }
    const id = String(input.id)
    messages.push({ id, type: "user", content: [{ type: "text", text }] })
    messages.push({
      id: `${id}-reply`,
      type: "assistant",
      content: [{ type: "text", text: reply }],
    })
    return { id }
  }

  wait(): Promise<unknown> {
    return Promise.resolve(undefined)
  }
  context({ sessionID }: { sessionID: string }): Promise<readonly unknown[]> {
    return Promise.resolve(this.turns.get(sessionID) ?? [])
  }
  synthetic(input: Record<string, unknown>): Promise<unknown> {
    this.notices.push(input)
    return Promise.resolve({})
  }
  interrupt({ sessionID }: { sessionID: string }): Promise<unknown> {
    this.interrupted.push(sessionID)
    return Promise.resolve(undefined)
  }
}

async function command(api: CommandSessions, enabled = true): Promise<CommandDefinition> {
  const commands = new Map<string, CommandDefinition>()
  const context = {
    session: api,
    model: {
      list: async () => ({ data: [{ providerID: "test", id: "chosen", enabled, variants: [] }] }),
    },
    tool: {
      transform: async (callback: (editor: unknown) => void) =>
        callback({ namespace: () => undefined, add: () => undefined }),
    },
    command: {
      transform: async (callback: (editor: unknown) => void) =>
        callback({
          add: (definition: CommandDefinition) => commands.set(definition.name, definition),
        }),
    },
  } as unknown as PluginContext
  await setupMakina(context)
  const selected = commands.get("makina-implement")
  if (!selected) throw new Error("implementation command missing")
  return selected
}

test("implementation command keeps role packets out of the parent and relays one truthful report", async () => {
  await repository()
  const api = new CommandSessions()
  const implement = await command(api)
  await implement.execute({
    sessionID: "parent",
    prompt: { text: "1" },
    delivery: "queue",
  } as never)
  expect(api.children).toHaveLength(EXPECTED_ROLE_CHILDREN)
  expect(api.interrupted).toHaveLength(EXPECTED_ROLE_CHILDREN)
  expect(api.parentPrompts).toHaveLength(1)
  expect(api.parentPrompts[0]).toStartWith(REPORT_FRAME)
  expect(api.parentPrompts[0]).toContain("completed: plan 0001-result")
  expect(api.notices[0]?.text).toContain("started on test/chosen")
  expect(api.notices[0]?.description).toContain("result started on test/chosen")
  expect(api.notices.some((notice) => notice.description === "Task result: develop.")).toBe(true)
  expect(api.notices.some((notice) => notice.description === "Task result: review.")).toBe(true)
  expect(
    api.notices.some((notice) => String(notice.description).startsWith("Task result done:")),
  ).toBe(true)
  expect(api.notices.every((notice) => notice.resume === false)).toBe(true)
  expect(api.notices.some((notice) => String(notice.text).includes("Task result landed as"))).toBe(
    true,
  )
  expect((await gitOk(root, ["status", "--porcelain"])).trim()).toBe("")
})

test("a failed final relay cannot misreport a successfully landed plan as factory failure", async () => {
  await repository()
  const api = new CommandSessions()
  api.failReport = true
  const implement = await command(api)
  await implement.execute({
    sessionID: "parent",
    prompt: { text: "1" },
    delivery: "steer",
  } as never)
  expect(api.parentPrompts).toHaveLength(1)
  expect(api.notices.at(-1)?.text).toContain("completed: plan 0001-result")
  expect(api.notices.at(-1)?.text).toContain("Final-report relay unavailable")
  expect(api.notices.at(-1)?.description).toContain("completed: plan 0001-result")
  expect(api.notices.at(-1)?.text).not.toContain("Makina factory failed")
  expect(await Bun.file(join(root, "docs/plans/0001-result/STATUS.md")).text()).toContain(
    "status: completed",
  )
})

test("disabled inherited models refuse without spawning or mutating the repository", async () => {
  await repository()
  const api = new CommandSessions()
  const before = await gitOk(root, ["rev-parse", "HEAD"])
  const implement = await command(api, false)
  await implement.execute({
    sessionID: "parent",
    prompt: { text: "1" },
    delivery: "queue",
  } as never)
  expect(api.children).toEqual([])
  expect(api.parentPrompts[0]).toContain("model test/chosen is unavailable")
  expect(await gitOk(root, ["rev-parse", "HEAD"])).toBe(before)
})

import { mock } from "bun:test"
import { mkdir, mkdtemp, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { CommandDefinition, CommandInvocation } from "@opencode/plugin/promise/command"
import type { Context as PluginContext } from "@opencode/plugin/promise/plugin"
import { gitOk } from "../src/git.ts"
import { setupMakina } from "../src/plugin.ts"
import type { RepairRole } from "../src/repairDriver.ts"
import type { SessionApi } from "../src/sessions.ts"
import { completeReport } from "./developerReport.ts"
import { removeFixtures } from "./execution.ts"
import { withPluginHooks } from "./pluginHooks.ts"
import { runTaskModel } from "./taskModel.ts"

interface Tool {
  name: string
  execute: (
    input: unknown,
    execution: { sessionID: string; signal: AbortSignal; progress: () => Promise<void> },
  ) => Promise<{ content: string }>
}

export const ACCEPT_REPAIR = JSON.stringify({
  verdict: "ACCEPT",
  findings: [],
  targets: ["0004-target"],
  checks: [{ command: "git diff --check", exitCode: 0, output: "" }],
})

interface MockRepairState {
  sessions: Map<string, Record<string, unknown>>
  messages: Map<string, unknown[]>
  info: Record<string, unknown>
  worker: (role: RepairRole, text: string, signal: AbortSignal) => Promise<string>
  probe?: (sessionId: string) => Promise<unknown>
  earlySummary?: string
  earlyOnce?: boolean
  takeover: boolean
}

async function simulateRepairTurn(
  state: MockRepairState,
  input: Parameters<SessionApi["prompt"]>[0],
  signal: AbortSignal,
): Promise<unknown> {
  if (!state.sessions.has(input.sessionID)) return {}
  const before = state.messages.get(input.sessionID) ?? []
  before.push({ type: "user", id: input.id, content: [{ type: "text", text: input.text }] })
  state.messages.set(input.sessionID, before)
  const title = String(state.sessions.get(input.sessionID)?.title)
  const earlySummary = state.earlySummary
  if (title.startsWith("Repair orchestrator") && state.earlyOnce) {
    state.earlySummary = undefined
    state.earlyOnce = false
  }
  const role = title.startsWith("Architect review") ? "reviewer" : "architect"
  if (!title.startsWith("Repair orchestrator")) await state.probe?.(input.sessionID)
  const text = title.startsWith("Repair orchestrator")
    ? (earlySummary ??
      (await runTaskModel({
        sessionId: input.sessionID,
        prompt: input.text,
        signal,
        decide: (packet) => {
          if (state.takeover) {
            state.takeover = false
            return JSON.stringify({
              role: "architect",
              instructions: "The repair is deadlocked; take over directly.",
            })
          }
          return JSON.stringify({
            role: packet.includes("# Required delegate\nreviewer") ? "reviewer" : "developer",
            instructions: "Use the actual accumulated findings and verify the targeted repair.",
          })
        },
      })))
    : await state.worker(role, input.text, signal)
  before.push({
    type: "assistant",
    id: `reply-${before.length}`,
    content: [{ type: "text", text }],
    finish: "stop",
  })
  return { id: input.id }
}

async function defaultRepairWorker(root: string, role: RepairRole): Promise<string> {
  await gitOk(root, ["diff", "--check"])
  return role === "reviewer"
    ? ACCEPT_REPAIR
    : completeReport("Verified repair committed; original refusal cleared.")
}

function modelInfo(root: string): Record<string, unknown> {
  return {
    location: { directory: root },
    model: { providerID: "test", id: "main", variant: "high" },
  }
}

function repairMockApi(
  root: string,
  state: MockRepairState,
  methods: Omit<SessionApi, "get" | "move" | "remove">,
): SessionApi {
  return {
    ...methods,
    get: ({ sessionID }) =>
      Promise.resolve(
        state.sessions.has(sessionID) ? { location: { directory: root } } : state.info,
      ),
    move: () => Promise.resolve(),
    remove: () => Promise.resolve(),
  }
}

export function repairSessionHarness(root: string) {
  const sessions = new Map<string, Record<string, unknown>>()
  const messages = new Map<string, unknown[]>()
  const worker = (role: RepairRole) => defaultRepairWorker(root, role)
  const state: MockRepairState = {
    sessions,
    messages,
    info: modelInfo(root),
    worker,
    takeover: false,
  }
  const create = mock<SessionApi["create"]>((input) => {
    const id = sessions.size ? `repair-role-${sessions.size}` : "repair-child"
    sessions.set(id, input ?? {})
    return Promise.resolve({ id })
  })
  const prompt = mock<SessionApi["prompt"]>((input, options) =>
    simulateRepairTurn(state, input, options?.signal ?? new AbortController().signal),
  )
  const wait = mock<SessionApi["wait"]>(() => Promise.resolve())
  const interrupt = mock<NonNullable<SessionApi["interrupt"]>>(() => Promise.resolve())
  const synthetic = mock<NonNullable<SessionApi["synthetic"]>>(() => Promise.resolve())
  const contextMessages = mock<SessionApi["context"]>(({ sessionID }) =>
    Promise.resolve(messages.get(sessionID) ?? []),
  )
  const methods = {
    create,
    prompt,
    wait,
    interrupt,
    synthetic,
    context: contextMessages,
  }
  const api = repairMockApi(root, state, methods)
  return {
    api,
    ...methods,
    contextMessages,
    sessions,
    setInfo: (value: Record<string, unknown>) => {
      state.info = value
    },
    setWorker: (handler: MockRepairState["worker"]) => {
      state.worker = handler
    },
    endEarly: (text: string) => {
      state.earlySummary = text
    },
    endEarlyOnce: (text: string) => {
      state.earlySummary = text
      state.earlyOnce = true
    },
    setProbe: (probe: NonNullable<MockRepairState["probe"]>) => {
      state.probe = probe
    },
    deadlock: () => {
      state.takeover = true
    },
  }
}

function repairRegistry(api: SessionApi) {
  const commands = new Map<string, CommandDefinition>()
  const tools = new Map<string, Tool>()
  const models = mock(() =>
    Promise.resolve({
      data: ["main", "orchestrator", "developer", "reviewer", "architect"].map((id) => ({
        enabled: true,
        providerID: "test",
        id,
        variants: [{ id: "high" }, { id: "careful" }],
      })),
    }),
  )
  const context = {
    session: api,
    model: { list: models },
    tool: {
      transform: async (callback: (editor: unknown) => void) =>
        callback({
          namespace: () => undefined,
          add: (definition: Tool) => tools.set(definition.name, definition),
        }),
    },
    command: {
      transform: async (callback: (editor: unknown) => void) =>
        callback({
          add: (definition: CommandDefinition) => commands.set(definition.name, definition),
        }),
    },
  } as unknown as PluginContext
  return { context, models, commands, tools }
}

export async function repairHarness(options: { git?: boolean; nested?: boolean } = {}) {
  const root = await mkdtemp(join(tmpdir(), "makina-repair-command-"))
  if (options.git !== false) {
    await gitOk(root, ["init", "-q", "-b", "main"])
    await gitOk(root, ["config", "user.email", "test@example.invalid"])
    await gitOk(root, ["config", "user.name", "Test"])
    await gitOk(root, ["commit", "--allow-empty", "-qm", "chore: seed repository"])
    await seedRepairPlan(root)
  }
  const h = repairSessionHarness(root)
  if (options.nested) {
    await mkdir(join(root, "src"))
    h.setInfo({
      location: { directory: join(root, "src") },
      model: { providerID: "test", id: "main", variant: "high" },
    })
  }
  const { context, models, commands, tools } = repairRegistry(h.api)
  const hooks = withPluginHooks(context)
  h.setProbe((sessionId) => hooks.shell(sessionId, 'printf "%s" "$TMPDIR"'))
  const dispose = await setupMakina(hooks.context)
  return {
    ...h,
    root,
    models,
    shellEnvironments: hooks.environments,
    shell: hooks.shell,
    dispose,
    close: async () => {
      await dispose()
      await removeFixtures([root])
    },
    configure: async (text: string) => {
      await mkdir(join(root, ".makina"), { recursive: true })
      await writeFile(join(root, ".makina/factory.toml"), `base_branch = "main"\n${text}`)
    },
    feedback: (sessionId = "invoking-session", signal = new AbortController().signal) =>
      tools
        .get("repair_feedback")!
        .execute({}, { sessionID: sessionId, signal, progress: () => Promise.resolve() }),
    invoke: (text = "", delivery?: "steer" | "queue", attachments = {}) =>
      commands.get("makina-repair")!.execute({
        sessionID: "invoking-session",
        prompt: { text, ...attachments },
        delivery,
      } as CommandInvocation),
  }
}

async function seedRepairPlan(root: string): Promise<void> {
  const path = join(root, "docs/plans/0004-target")
  await mkdir(join(path, "tasks"), { recursive: true })
  await mkdir(join(root, ".makina"))
  await writeFile(join(root, ".gitignore"), ".makina/\n")
  await writeFile(join(root, ".makina/factory.toml"), 'base_branch = "main"\n')
  await writeFile(
    join(path, "PLAN.md"),
    '---\nobjective: Repair target\nstatus: todo\nchecks: [{name: integration-whitespace, command: "git diff --check"}]\nexecution_checks: [{name: execution, tasks: [proof], role: developer, operations: [edit], command: "git diff --check"}, {name: integration-execution, tasks: ["$integration"], role: architect, command: "git diff --check"}]\n---\n# Scope\n',
  )
  await writeFile(join(path, "STATUS.md"), "---\nstatus: todo\n---\n")
  await writeFile(
    join(path, "ARCHITECTURE.md"),
    "# Architecture\n\n## Invariants\n\nNone — no shared invariants.\n\n## State\n\nNone — no state.\n\n## Untrusted inputs\n\nNone — no input.\n",
  )
  await writeFile(
    join(path, "tasks/0101-proof.md"),
    "---\nid: proof\ntitle: Proof\nworkstream: '0100'\nkind: task\ndepends_on: []\ngated: false\ntouches: [src/proof.ts]\nstatus: todo\nmerged_as: ''\nchecks: [{name: focused, command: 'git diff --check'}]\n---\n# Proof\n\n**Steps:**\n1. Implement the proof.\n\n- **Done when:** `git diff --check` succeeds.\n",
  )
  await gitOk(root, ["add", "--", ".gitignore", "docs/plans"])
  await gitOk(root, ["commit", "-qm", "test: seed published repair target"])
}

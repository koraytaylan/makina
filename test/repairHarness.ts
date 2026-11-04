import { mock } from "bun:test"
import { mkdir, mkdtemp, writeFile } from "node:fs/promises"
import { join } from "node:path"
import type { CommandInvocation } from "@opencode/plugin/promise/command"
import type { Context as PluginContext } from "@opencode/plugin/promise/plugin"
import type { Info } from "@opencode/plugin/promise/tool"
import { REPAIR_COMMAND_NAME } from "../src/commandText.ts"
import { fixtureScratchRoot } from "../src/execution.ts"
import { PROVIDER_ID_KEY, SESSION_ID_FIELD } from "../src/externalKeys.ts"
import { gitOk } from "../src/git.ts"
import { setupMakina } from "../src/opencode/plugin.ts"
import { pluginSessions } from "../src/opencode/pluginSessions.ts"
import type { RepairRole } from "../src/repairDriver.ts"
import { finishRoleSession } from "../src/roleFinish.ts"
import { spawnSession } from "../src/roleSpawn.ts"
import type { PromptInput, SessionApi, SpawnOptions } from "../src/sessions.ts"
import type { Gate, PermissionRule } from "../src/types.ts"
import { completeReport } from "./developerReport.ts"
import { initTestRepository, removeFixtures } from "./execution.ts"
import { neutralView } from "./neutralSession.ts"
import { pluginRegistry, withPluginHooks } from "./pluginHooks.ts"
import { required } from "./required.ts"
import { runTaskModel } from "./taskModel.ts"

interface Tool {
  name: string
  execute: (
    input: unknown,
    execution: { [SESSION_ID_FIELD]: string; signal: AbortSignal; progress: () => Promise<void> },
  ) => Promise<{ content: string }>
}

const ACCEPT_REPAIR = JSON.stringify({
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
  /** Directory each session was last moved to; sessions start in the invoking root. */
  locations: Map<string, string>
}

async function simulateRepairTurn(
  state: MockRepairState,
  input: PromptInput,
  signal: AbortSignal,
): Promise<unknown> {
  if (!state.sessions.has(input.sessionID)) {
    return {}
  }
  const before = state.messages.get(input.sessionID) ?? []
  before.push({ type: "user", id: input.id, content: [{ type: "text", text: input.text }] })
  state.messages.set(input.sessionID, before)
  const title = String(state.sessions.get(input.sessionID)?.title)
  const { earlySummary } = state
  if (title.startsWith("Repair orchestrator") && state.earlyOnce) {
    state.earlySummary = undefined
    state.earlyOnce = false
  }
  let role: "architect" | "reviewer"
  if (title.startsWith("Architect review")) {
    role = "reviewer"
  } else {
    role = "architect"
  }
  if (!title.startsWith("Repair orchestrator")) {
    await state.probe?.(input.sessionID)
  }
  let text: string
  if (title.startsWith("Repair orchestrator")) {
    text =
      earlySummary ??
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
          let choice: "developer" | "reviewer"
          if (packet.includes("# Required delegate\nreviewer")) {
            choice = "reviewer"
          } else {
            choice = "developer"
          }
          return JSON.stringify({
            role: choice,
            instructions: "Use the actual accumulated findings and verify the targeted repair.",
          })
        },
      }))
  } else {
    text = await state.worker(role, input.text, signal)
  }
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
  if (role === "reviewer") {
    return ACCEPT_REPAIR
  }
  return completeReport("Verified repair committed; original refusal cleared.")
}

function modelInfo(directory: string): Record<string, unknown> {
  return {
    location: { directory },
    model: { [PROVIDER_ID_KEY]: "test", id: "main", variant: "high" },
  }
}

/** The OpenCode-native session fake: its records are OpenCode's, mapped to the core shapes by the adapter. */
type NativeSession = PluginContext["session"]

function repairMockApi(root: string, state: MockRepairState, methods: object): NativeSession {
  return {
    ...methods,
    get: ({ sessionID }: { [SESSION_ID_FIELD]: string }) => {
      let choice2: Record<string, unknown>
      if (state.sessions.has(sessionID)) {
        choice2 = { location: { directory: state.locations.get(sessionID) ?? root } }
      } else {
        choice2 = state.info
      }
      return Promise.resolve(choice2)
    },
    move: ({ sessionID, directory }: { [SESSION_ID_FIELD]: string; directory: string }) => {
      state.locations.set(sessionID, directory)
      return Promise.resolve()
    },
    remove: () => Promise.resolve(),
  } as unknown as NativeSession
}

/** The session mocks the repair fake records: each call is observable, and prompts run a scripted turn. */
function repairMethodMocks(
  sessions: Map<string, Record<string, unknown>>,
  messages: Map<string, unknown[]>,
  state: MockRepairState,
) {
  const create = mock((input: Record<string, unknown> = {}) => {
    let id: string
    if (sessions.size > 0) {
      id = `repair-role-${sessions.size}`
    } else {
      id = "repair-child"
    }
    sessions.set(id, input)
    return Promise.resolve({ id })
  })
  const prompt = mock((input: PromptInput, options?: { signal?: AbortSignal }) =>
    simulateRepairTurn(state, input, options?.signal ?? new AbortController().signal),
  )
  const wait = mock((_input: { [SESSION_ID_FIELD]: string }) => Promise.resolve())
  const interrupt = mock((_input: { [SESSION_ID_FIELD]: string }) => Promise.resolve())
  const synthetic = mock(
    (_input: { [SESSION_ID_FIELD]: string; text: string; description?: string }) =>
      Promise.resolve(),
  )
  const contextMessages = mock(({ sessionID }: { [SESSION_ID_FIELD]: string }) =>
    Promise.resolve(messages.get(sessionID) ?? []),
  )
  return { create, prompt, wait, interrupt, synthetic, contextMessages }
}

function repairSessionHarness(root: string) {
  const sessions = new Map<string, Record<string, unknown>>()
  const messages = new Map<string, unknown[]>()
  const worker = (role: RepairRole) => defaultRepairWorker(root, role)
  const state: MockRepairState = {
    sessions,
    messages,
    info: modelInfo(root),
    worker,
    takeover: false,
    locations: new Map(),
  }
  const { create, prompt, wait, interrupt, synthetic, contextMessages } = repairMethodMocks(
    sessions,
    messages,
    state,
  )
  const methods = {
    create,
    prompt,
    wait,
    interrupt,
    synthetic,
    context: contextMessages,
  }
  // The core-facing api is the host-neutral view of the native fake, as the OpenCode adapter maps it.
  const native = repairMockApi(root, state, methods)
  const api = neutralView(native)
  return {
    api,
    native,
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

function repairRegistry(api: NativeSession) {
  const models = mock(() =>
    Promise.resolve({
      data: ["main", "orchestrator", "developer", "reviewer", "architect"].map((id) => ({
        enabled: true,
        [PROVIDER_ID_KEY]: "test",
        id,
        variants: [{ id: "high" }, { id: "careful" }],
      })),
    }),
  )
  return { ...pluginRegistry<Tool>({ session: api, model: { list: models } }), models }
}

async function repairHarness(options: { git?: boolean; nested?: boolean } = {}) {
  await mkdir(fixtureScratchRoot(), { recursive: true })
  const root = await mkdtemp(join(fixtureScratchRoot(), "makina-repair-command-"))
  if (options.git !== false) {
    await seedRepairRepository(root)
    await seedRepairPlan(root)
  }
  const h = repairSessionHarness(root)
  if (options.nested) {
    await mkdir(join(root, "src"))
    h.setInfo(modelInfo(join(root, "src")))
  }
  const { context, models, commands, tools } = repairRegistry(h.native)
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
      required(tools.get("repair_feedback"), "tools get repair_feedback").execute(
        {},
        { [SESSION_ID_FIELD]: sessionId, signal, progress: () => Promise.resolve() },
      ),
    invoke: (text = "", delivery?: "steer" | "queue", attachments = {}) =>
      required(commands.get(REPAIR_COMMAND_NAME), "commands get REPAIR_COMMAND_NAME").execute({
        [SESSION_ID_FIELD]: "invoking-session",
        prompt: { text, ...attachments },
        delivery,
      } as CommandInvocation),
  }
}

/** A Git repository on `main` whose ignored `.makina/factory.toml` names that base branch. */
async function seedRepairRepository(root: string): Promise<void> {
  await initTestRepository(root)
  await mkdir(join(root, ".makina"))
  await writeFile(join(root, ".gitignore"), ".makina/\n")
  await writeFile(join(root, ".makina/factory.toml"), 'base_branch = "main"\n')
  await gitOk(root, ["add", "--", ".gitignore"])
  await gitOk(root, ["commit", "-qm", "chore: seed repository"])
}

async function seedRepairPlan(root: string): Promise<void> {
  const path = join(root, "docs/plans/0004-target")
  await mkdir(join(path, "tasks"), { recursive: true })
  await writeFile(
    join(path, "PLAN.md"),
    '---\ntoolchains: [bun, git]\nobjective: Repair target\nstatus: todo\nchecks: [{name: integration-whitespace, command: "git diff --check"}]\nexecution_checks: [{name: execution, tasks: [proof], role: developer, operations: [edit], command: "git diff --check"}, {name: integration-execution, tasks: ["$integration"], role: architect, command: "git diff --check"}]\n---\n# Scope\n',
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
  await gitOk(root, ["add", "--", "docs/plans"])
  await gitOk(root, ["commit", "-qm", "test: seed published repair target"])
}

/** A committed Git checkout, the kind of directory every factory role works in; removed by `cleanups`. */
async function roleCheckout(cleanups: Array<() => Promise<void>>): Promise<string> {
  await mkdir(fixtureScratchRoot(), { recursive: true })
  const root = await mkdtemp(join(fixtureScratchRoot(), "makina-role-checkout-"))
  cleanups.push(() => removeFixtures([root]))
  await initTestRepository(root)
  await gitOk(root, ["commit", "-q", "--allow-empty", "-m", "test: empty checkout"])
  return root
}

/** Spawns an unrestricted architect in a directory with given permissions and a spawn scope. */
function scopedSpawner(api: SessionApi, children: string[]) {
  return (
    directory: string,
    permissions: PermissionRule[],
    scope: Pick<SpawnOptions, "toolchains" | "readable">,
  ): Promise<string> =>
    spawnFixtureRole(api, children, {
      directory,
      permissions,
      verification: [],
      unrestrictedVerification: true,
      ...scope,
    })
}

/** Spawn one fixture role under the `parent` session, recording it in `children` for cleanup. */
async function spawnFixtureRole(
  api: SessionApi,
  children: string[],
  options: Omit<SpawnOptions, "parentID" | "title" | "model">,
): Promise<string> {
  const id = await spawnSession(api, {
    ...Object.fromEntries([["parentID", "parent"]]),
    title: "Role environment regression",
    model: "test/main",
    ...options,
  } as SpawnOptions)
  children.push(id)
  return id
}

/**
 * A native-shaped plugin host over the repair session harness with the makina
 * session adapter installed, in a committed checkout; `spawn` starts a role
 * session there or in another directory. Everything is disposed by `cleanups`.
 */
async function pluginSessionsFixture(cleanups: Array<() => Promise<void>>) {
  await mkdir(fixtureScratchRoot(), { recursive: true })
  const root = await mkdtemp(join(fixtureScratchRoot(), "makina-native-plugin-"))
  // Roles verify in a Git checkout, whose state the checked sweep guards.
  await initTestRepository(root)
  await gitOk(root, ["commit", "-q", "--allow-empty", "-m", "test: empty checkout"])
  const native = repairSessionHarness(root)
  const tools = new Map<string, Info>()
  const namespaces: unknown[] = []
  const context = {
    session: native.native,
    tool: {
      transform: (callback: (editor: unknown) => void) => {
        callback({
          namespace: (info: unknown) => namespaces.push(info),
          add: (tool: Info) => tools.set(tool.name, tool),
        })
        return Promise.resolve({ dispose: () => Promise.resolve() })
      },
    },
  } as unknown as PluginContext
  const hooks = withPluginHooks(context)
  const isolated = await pluginSessions(hooks.context)
  const children: string[] = []
  cleanups.push(async () => {
    await Promise.all(children.map((id) => finishRoleSession(isolated.api, "parent", id)))
    await isolated.dispose()
    await removeFixtures([root])
  })
  return {
    root,
    native,
    hooks,
    isolated,
    tools,
    namespaces,
    spawn: async (
      directory = root,
      verification?: Gate[],
      unrestrictedVerification = false,
      permissions: PermissionRule[] = [],
    ) => {
      await mkdir(directory, { recursive: true })
      return spawnFixtureRole(isolated.api, children, {
        directory,
        permissions,
        verification,
        unrestrictedVerification,
      })
    },
    spawnScoped: scopedSpawner(isolated.api, children),
  }
}

export {
  ACCEPT_REPAIR,
  pluginSessionsFixture,
  repairHarness,
  repairSessionHarness,
  roleCheckout,
  seedRepairRepository,
}

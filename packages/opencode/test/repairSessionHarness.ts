/** The repair session fake: an OpenCode-native session API whose prompts run scripted worker turns. */
import { mock } from "bun:test"
import { parseFactoryConfig } from "@makina/core/config.ts"
import { PROVIDER_ID_KEY, SESSION_ID_FIELD } from "@makina/core/externalKeys.ts"
import { gitOk } from "@makina/core/git.ts"
import { RepairDriver } from "@makina/core/repairDriver.ts"
import type { RepairRole } from "@makina/core/repairRoles.ts"
import type { PromptInput } from "@makina/core/sessions.ts"
import { completeReport } from "@makina/core/test/developerReport.ts"
import type { Context as PluginContext } from "@opencode/plugin/promise/plugin"
import { neutralView } from "./neutralSession.ts"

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
  let role: "architect" | "reviewer"
  if (title.startsWith("Architect review")) {
    role = "reviewer"
  } else {
    role = "architect"
  }
  await state.probe?.(input.sessionID)
  const text = await state.worker(role, input.text, signal)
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
    const id = `repair-role-${sessions.size + 1}`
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
    setProbe: (probe: NonNullable<MockRepairState["probe"]>) => {
      state.probe = probe
    },
  }
}

/** A repair driver of `root` over the harness's sessions, naming no target. */
function repairDriverOver(
  root: string,
  sessions: ReturnType<typeof repairSessionHarness>,
  config = parseFactoryConfig(""),
): RepairDriver {
  return new RepairDriver({
    api: {
      ...sessions.api,
      environment: () => Promise.resolve(),
      clearEnvironment: () => Promise.resolve(),
    },
    root,
    parentId: "conversation",
    brief: "Repair the targeted plan",
    config,
    models: { architect: "test/main#high" },
    turns: { retries: 0, backoffMs: 0 },
    requiredTargets: [],
  })
}

export type { NativeSession }
export { ACCEPT_REPAIR, modelInfo, repairDriverOver, repairSessionHarness }

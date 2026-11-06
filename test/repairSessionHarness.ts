/** The repair session fake: an OpenCode-native session API whose prompts run scripted orchestrator and worker turns. */
import { mock } from "bun:test"
import type { Context as PluginContext } from "@opencode/plugin/promise/plugin"
import { parseFactoryConfig } from "../src/config.ts"
import { PROVIDER_ID_KEY, SESSION_ID_FIELD } from "../src/externalKeys.ts"
import { gitOk } from "../src/git.ts"
import { RepairDriver } from "../src/repairDriver.ts"
import type { RepairRole } from "../src/repairRoles.ts"
import type { PromptInput } from "../src/sessions.ts"
import { completeReport } from "./developerReport.ts"
import { neutralView } from "./neutralSession.ts"
import { runTaskModel } from "./taskModel.ts"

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

/** A repair driver of `root` over the harness's sessions, naming no target. */
function repairDriverOver(
  root: string,
  sessions: ReturnType<typeof repairSessionHarness>,
  config = parseFactoryConfig(""),
  drivesStages?: true,
): RepairDriver {
  return new RepairDriver({
    api: {
      ...sessions.api,
      environment: () => Promise.resolve(),
      clearEnvironment: () => Promise.resolve(),
    },
    root,
    parentId: "coordinator",
    brief: "Repair the targeted plan",
    config,
    models: { orchestrator: "test/main#high", architect: "test/main#high" },
    turns: { retries: 0, backoffMs: 0 },
    requiredTargets: [],
    drivesStages,
  })
}

export type { NativeSession }
export { ACCEPT_REPAIR, modelInfo, repairDriverOver, repairSessionHarness }

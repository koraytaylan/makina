/**
 * Shared fixtures of the Claude Code session API suites: a runtime bound to a fake supervisor, the main
 * session, a checkout, and the role admission helpers.
 */

import { join } from "node:path"
import { LOOPBACK_HOST } from "../src/claude/bridgeProtocol.ts"
import type { HostRequestPayload } from "../src/claude/bridgeRequests.ts"
import type { McpToolCallResult } from "../src/claude/contract.ts"
import { SESSION_ID_FIELD } from "../src/claude/contract.ts"
import type {
  CreateRoleProcess,
  MainSessionFacts,
  RoleEvent,
  TurnEvent,
} from "../src/claude/roleContract.ts"
import { createRoleSupervisor } from "../src/claude/roleProcesses.ts"
import { parseRoleStreamLine } from "../src/claude/roleStream.ts"
import { RUN_EVENTS_REGISTRY_NAME } from "../src/claude/runEvents.ts"
import { createClaudeSessionApi } from "../src/claude/sessionApi.ts"
import { bindClaudeRoleRuntime } from "../src/claude/sessionRuntime.ts"
import type { ProcessRoleRuntime } from "../src/claude/sessionState.ts"
import { errorMessage } from "../src/errorMessage.ts"
import { registryKey } from "../src/hostRegistry.ts"
import { ROLE_EXECUTABLE } from "../src/roleHomeTrees.ts"
import type { SessionApi } from "../src/sessions.ts"
import { FakeRoleProcess } from "./claudeFakeRoleProcess.ts"
import { failureOf } from "./claudeRoleLifecycleFixtures.ts"
import { TMP_VARIABLE } from "./env.ts"
import { initTestRepository } from "./execution.ts"
import { apiFailureLine } from "./fixtures/claudeStubRecords.ts"

/**
 * The role process fake of the Claude Code session API suites: start, send, interrupt and close are
 * recorded, and the events a real process would stream are injected with `emit` and `exit`.
 */
/** `SessionApi` methods the tests call; the optional ones are required here, so a missing one fails loudly. */
type Api = SessionApi & { readonly bindsCheckoutAtCreate: true }

const PROMPT_ID_FIELD = "promptID"
/** Bound on the clearEnvironment test: it waits out the stop grace while its turn keeps running. */
const CLEAR_TEST_TIMEOUT_MS = 15_000
const MAIN_SESSION = "ses_main"
const UNKNOWN_SESSION = "session-2"
const TURN_TOKENS = { input: 10, output: 4, reasoning: 0, cacheRead: 3, cacheWrite: 2 }
const SONNET_HIGH = "sonnet#high"

/** Real role processes for a harness: the launcher executable and the factory that spawns it. */
interface RealRoles {
  readonly executable: string
  readonly createProcess: CreateRoleProcess
}

interface Harness {
  readonly runtime: ProcessRoleRuntime
  readonly processes: FakeRoleProcess[]
  readonly published: HostRequestPayload[]
  readonly registered: string[]
  /** The bridge tool names each role registration offered, in registration order. */
  readonly offered: (readonly string[])[]
  readonly unregistered: string[]
  readonly facts: { value: MainSessionFacts | undefined }
  readonly stateRoot: string
  /** Makes the next created process fail its start. */
  failNextStart: (error: Error) => void
  /** Holds the next created process's start until the gate opens. */
  gateNextStart: (gate: Promise<void>) => void
}

/** A factory of fake role processes, each recorded in `processes` with the start failure or gate queued for it. */
function fakeProcessFactory(
  processes: FakeRoleProcess[],
  pendingStarts: Error[],
  pendingGates: Promise<void>[],
): CreateRoleProcess {
  return () => {
    const fake = new FakeRoleProcess()
    const failure = pendingStarts.shift()
    if (failure !== undefined) {
      fake.failStart = failure
    }
    fake.startGate = pendingGates.shift()
    processes.push(fake)
    return fake
  }
}

/** A harness whose supervisor starts fake processes, or the real ones when `real` names a launcher. */
async function harness(makeScratch: () => Promise<string>, real?: RealRoles): Promise<Harness> {
  const stateRoot = await makeScratch()
  const processes: FakeRoleProcess[] = []
  const published: HostRequestPayload[] = []
  const registered: string[] = []
  const offered: (readonly string[])[] = []
  const unregistered: string[] = []
  const facts: { value: MainSessionFacts | undefined } = { value: undefined }
  const pendingStarts: Error[] = []
  const pendingGates: Promise<void>[] = []
  const runtime: ProcessRoleRuntime = {
    roles: createRoleSupervisor({
      executable: real?.executable ?? ROLE_EXECUTABLE,
      graceMs: 0,
      createProcess:
        real?.createProcess ?? fakeProcessFactory(processes, pendingStarts, pendingGates),
    }),
    bridge: {
      url: `http://${LOOPBACK_HOST}:1/mcp`,
      register: ({ sessionId, tools }) => {
        registered.push(sessionId)
        offered.push(tools)
        return { token: `token-${sessionId}` }
      },
      unregister: (sessionId) => {
        unregistered.push(sessionId)
      },
      close: () => Promise.resolve(),
    },
    stateRoot,
    protectedPaths: [stateRoot],
    invokeTool: (): Promise<McpToolCallResult> =>
      Promise.resolve({ content: [{ type: "text", text: "{}" }], isError: false }),
    mainFacts: () => facts.value,
    publish: (payload) => {
      published.push(payload)
    },
  }
  return {
    runtime,
    processes,
    published,
    registered,
    offered,
    unregistered,
    facts,
    stateRoot,
    failNextStart: (error) => {
      pendingStarts.push(error)
    },
    gateNextStart: (gate) => {
      pendingGates.push(gate)
    },
  }
}

let unbind: (() => void) | undefined

/** Unbinds the runtime a test bound; each test file runs it after every test. */
function unbindHarnessRuntime(): void {
  unbind?.()
  unbind = undefined
}

/** Binds the harness runtime for one test; the file's afterEach unbinds it. */
function bind(h: Harness): void {
  unbind = bindClaudeRoleRuntime(h.runtime)
}

/** A bound runtime, a fresh checkout and the main-session engine on it: the setup each session API test starts from. */
async function boundSession(
  makeScratch: () => Promise<string>,
  real?: RealRoles,
): Promise<{ h: Harness; directory: string; api: Api }> {
  const h = await harness(makeScratch, real)
  bind(h)
  const directory = await checkout(makeScratch)
  return { h, directory, api: engine(directory, MAIN_SESSION) }
}

/** The checkout a test role is created in: a fresh Git repository. */
async function checkout(makeScratch: () => Promise<string>): Promise<string> {
  const root = await makeScratch()
  await initTestRepository(root)
  return root
}

function engine(projectDir: string, sessionId: string | undefined): Api {
  return createClaudeSessionApi({ sessionId, projectDir }).api as Api
}

async function createRole(api: Api, directory: string, model = SONNET_HIGH): Promise<string> {
  const created = await api.create({
    title: "developer",
    parentId: undefined,
    directory,
    model,
    rules: [{ action: "allow", resource: "Read", effect: "allow" }],
  })
  return created.id
}

/** The refusal text a rejected call raised. */
async function failureTextOf(work: Promise<unknown>): Promise<string> {
  return errorMessage(await failureOf(work))
}

function assistant(messageId: string, text: string, stopReason: string | null = "end_turn") {
  return {
    kind: "assistant" as const,
    messageId,
    text,
    model: "claude-sonnet-5",
    stopReason,
    tokens: { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
  }
}

/** The assistant event the parser makes of an API failure record with `fields`. */
function apiFailure(fields?: Readonly<Record<string, unknown>>): RoleEvent {
  const line = parseRoleStreamLine(apiFailureLine(fields))
  if (line.kind !== "event") {
    throw new Error(`an API failure record parsed as ${line.kind}`)
  }
  return line.event
}

function turn(
  admissionId: string,
  outcome: TurnEvent["outcome"] = "succeeded",
  tokens = TURN_TOKENS,
): TurnEvent {
  return { kind: "turn", admissionId, outcome, error: undefined, tokens }
}

/**
 * Creates a role whose environment names `tmp` as its temporary directory (the fixture's `/x` by default) and sets
 * `extra` variables beside it; returns its id.
 */
async function environmentedRole(
  api: Api,
  directory: string,
  tmp = "/x",
  extra: Readonly<Record<string, string>> = {},
): Promise<string> {
  const sessionId = await createRole(api, directory)
  await api.environment?.({
    [SESSION_ID_FIELD]: sessionId,
    variables: { [TMP_VARIABLE]: tmp, ...extra },
    checkout: directory,
  })
  return sessionId
}

/** Creates a role, sets its environment and prompts it once; returns the role id and admission id. */
async function promptedRole(
  api: Api,
  directory: string,
  text = "do the task",
  admissionId = "msg_1",
): Promise<{ sessionId: string; admissionId: string }> {
  const sessionId = await createRole(api, directory)
  await api.environment?.({
    [SESSION_ID_FIELD]: sessionId,
    variables: { [TMP_VARIABLE]: join(directory, "tmp") },
    checkout: directory,
  })
  await api.prompt({ [SESSION_ID_FIELD]: sessionId, text, id: admissionId })
  return { sessionId, admissionId }
}

/** Empties the engine's run event ring, so a test starts with no event another test recorded. */
function clearRunEvents(): void {
  const host = globalThis as typeof globalThis & Record<symbol, unknown>
  delete host[registryKey(RUN_EVENTS_REGISTRY_NAME)]
}

export {
  type Api,
  apiFailure,
  assistant,
  bind,
  boundSession,
  CLEAR_TEST_TIMEOUT_MS,
  checkout,
  clearRunEvents,
  createRole,
  engine,
  environmentedRole,
  failureTextOf,
  type Harness,
  harness,
  MAIN_SESSION,
  PROMPT_ID_FIELD,
  promptedRole,
  SONNET_HIGH,
  TURN_TOKENS,
  turn,
  UNKNOWN_SESSION,
  unbind,
  unbindHarnessRuntime,
}

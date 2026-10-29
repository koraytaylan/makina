/**
 * Shared fixtures of the Claude Code session API suites: a runtime bound to a fake supervisor, the main
 * session, a checkout, and the role admission helpers.
 */

import { join } from "node:path"
import type { HostRequestPayload } from "../src/claude/bridgeRequests.ts"
import type { McpToolCallResult } from "../src/claude/contract.ts"
import { SESSION_ID_FIELD } from "../src/claude/contract.ts"
import type {
  MainSessionFacts,
  RoleEvent,
  RoleProcess,
  RoleSpec,
} from "../src/claude/roleContract.ts"
import { createRoleSupervisor } from "../src/claude/roleProcesses.ts"
import { bindClaudeRoleRuntime, createClaudeSessionApi } from "../src/claude/sessionApi.ts"
import type { ClaudeRoleRuntime } from "../src/claude/sessionState.ts"
import { errorMessage } from "../src/errorMessage.ts"
import type { SessionApi } from "../src/sessions.ts"
import { failureOf } from "./claudeRoleLifecycleFixtures.ts"
import { initTestRepository } from "./execution.ts"

/** `SessionApi` methods the tests call; the optional ones are required here, so a missing one fails loudly. */
type Api = SessionApi & { readonly bindsCheckoutAtCreate: true }

type ExitEvent = Extract<RoleEvent, { kind: "exit" }>
type TurnEvent = Extract<RoleEvent, { kind: "turn" }>

const PROMPT_ID_FIELD = "promptID"
const TMP_VARIABLE = "TMPDIR"
/** Bound on the clearEnvironment test: it waits out the stop grace while its turn keeps running. */
const CLEAR_TEST_TIMEOUT_MS = 15_000
const MAIN_SESSION = "ses_main"
const UNKNOWN_SESSION = "session-2"
const TURN_TOKENS = { input: 10, output: 4, reasoning: 0, cacheRead: 3, cacheWrite: 2 }
const SONNET_HIGH = "sonnet#high"
const NOT_THIS = "refused: session is not this Claude Code session"

/**
 * A role process the tests drive: start, send, interrupt and close are recorded, and the events a
 * real process would stream are injected with `emit` and `exit`.
 */
class FakeRoleProcess implements RoleProcess {
  readonly exited: Promise<ExitEvent>
  readonly started: RoleSpec[] = []
  readonly sent: { admissionId: string; text: string }[] = []
  interruptCalls = 0
  closes = 0
  failStart: Error | undefined
  failClose: Error | undefined
  sessionId = ""
  private readonly recorded: RoleEvent[] = []
  /** Pending turn waits; each returns whether it has settled and so can leave the list. */
  private waiters: (() => boolean)[] = []
  private resolveExit: (event: ExitEvent) => void = () => undefined

  constructor() {
    this.exited = new Promise((resolve) => {
      this.resolveExit = resolve
    })
  }

  start(spec: RoleSpec): Promise<void> {
    if (this.failStart !== undefined) {
      return Promise.reject(this.failStart)
    }
    this.sessionId = spec.sessionId
    this.started.push(spec)
    return Promise.resolve()
  }

  send(admissionId: string, text: string): Promise<void> {
    this.sent.push({ admissionId, text })
    return Promise.resolve()
  }

  awaitTurn(admissionId: string, signal: AbortSignal): Promise<TurnEvent> {
    return new Promise((resolve, reject) => {
      const check = (): boolean => {
        const found = this.recorded.find(
          (event): event is TurnEvent => event.kind === "turn" && event.admissionId === admissionId,
        )
        if (found !== undefined) {
          resolve(found)
        }
        return found !== undefined
      }
      if (check()) {
        return
      }
      this.waiters.push(check)
      signal.addEventListener("abort", () => reject(new Error("turn wait aborted")), { once: true })
    })
  }

  events(): readonly RoleEvent[] {
    return [...this.recorded]
  }

  interrupt(): Promise<void> {
    this.interruptCalls += 1
    return Promise.resolve()
  }

  close(): Promise<void> {
    this.closes += 1
    if (this.failClose !== undefined) {
      return Promise.reject(this.failClose)
    }
    this.exit(0)
    return Promise.resolve()
  }

  /** Records one streamed event and wakes every waiting turn. */
  emit(event: RoleEvent): void {
    this.recorded.push(event)
    this.waiters = this.waiters.filter((wake) => !wake())
  }

  /** The process exits; its exit event closes the stream, and later starts replace it. */
  exit(code: number): void {
    if (this.recorded.some((recorded) => recorded.kind === "exit")) {
      return
    }
    const event: ExitEvent = { kind: "exit", code, signal: null }
    this.recorded.push(event)
    this.resolveExit(event)
  }
}

interface Harness {
  readonly runtime: ClaudeRoleRuntime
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
}

async function harness(makeScratch: () => Promise<string>): Promise<Harness> {
  const stateRoot = await makeScratch()
  const processes: FakeRoleProcess[] = []
  const published: HostRequestPayload[] = []
  const registered: string[] = []
  const offered: (readonly string[])[] = []
  const unregistered: string[] = []
  const facts: { value: MainSessionFacts | undefined } = { value: undefined }
  const pendingStarts: Error[] = []
  const runtime: ClaudeRoleRuntime = {
    roles: createRoleSupervisor({
      executable: "claude",
      graceMs: 0,
      createProcess: () => {
        const fake = new FakeRoleProcess()
        const failure = pendingStarts.shift()
        if (failure !== undefined) {
          fake.failStart = failure
        }
        processes.push(fake)
        return fake
      },
    }),
    bridge: {
      url: "http://127.0.0.1:1/mcp",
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
async function refusalOf(work: Promise<unknown>): Promise<string> {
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

function turn(
  admissionId: string,
  outcome: TurnEvent["outcome"] = "succeeded",
  tokens = TURN_TOKENS,
): TurnEvent {
  return { kind: "turn", admissionId, outcome, error: undefined, tokens }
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

export {
  type Api,
  assistant,
  bind,
  CLEAR_TEST_TIMEOUT_MS,
  checkout,
  createRole,
  type ExitEvent,
  engine,
  type Harness,
  harness,
  MAIN_SESSION,
  NOT_THIS,
  PROMPT_ID_FIELD,
  promptedRole,
  refusalOf,
  SONNET_HIGH,
  TMP_VARIABLE,
  TURN_TOKENS,
  type TurnEvent,
  turn,
  UNKNOWN_SESSION,
  unbind,
  unbindHarnessRuntime,
}

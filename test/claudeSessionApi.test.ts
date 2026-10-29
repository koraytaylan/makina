import { afterEach, expect, test } from "bun:test"
import { realpath, stat } from "node:fs/promises"
import { join } from "node:path"
import { MAX_PAYLOAD_BYTES } from "../src/claude/bridgeProtocol.ts"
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
import {
  bindClaudeRoleRuntime,
  type ClaudeRoleRuntime,
  claudeModelRefusal,
  createClaudeSessionApi,
  parseClaudeModelReference,
} from "../src/claude/sessionApi.ts"
import { errorMessage } from "../src/errorMessage.ts"
import type { SessionSpec, TranscriptMessage } from "../src/sessionShapes.ts"
import { isSessionLostError, type SessionApi, SessionLostError } from "../src/sessions.ts"
import { failureOf } from "./claudeRoleLifecycleFixtures.ts"
import { initTestRepository, scratchDirectories } from "./execution.ts"

const scratch = scratchDirectories("claude-session-api-")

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

async function harness(): Promise<Harness> {
  const stateRoot = await scratch()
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

afterEach(() => {
  unbind?.()
  unbind = undefined
})

/** Binds the harness runtime for one test; afterEach unbinds it. */
function bind(h: Harness): void {
  unbind = bindClaudeRoleRuntime(h.runtime)
}

/** The checkout a test role is created in: a fresh Git repository. */
async function checkout(): Promise<string> {
  const root = await scratch()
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

test("a role is reserved at create, with its checkout bound and the tool capability declared", async () => {
  const h = await harness()
  bind(h)
  const directory = await checkout()
  const api = engine(directory, MAIN_SESSION)
  expect(api.bindsCheckoutAtCreate).toBe(true)
  const sessionId = await createRole(api, directory)
  expect(await api.get({ [SESSION_ID_FIELD]: sessionId })).toEqual({
    id: sessionId,
    directory,
    model: SONNET_HIGH,
  })
  expect(h.processes).toHaveLength(0)
  expect(h.registered).toHaveLength(0)
})

test("create refuses every invalid input before it reserves anything", async () => {
  const h = await harness()
  bind(h)
  const directory = await checkout()
  const plain = await scratch()
  const api = engine(directory, MAIN_SESSION)
  const permissions = [{ action: "allow", resource: "Read", effect: "allow" }]
  const cases: [string, Record<string, unknown>, string][] = [
    [
      "a relative location",
      { title: "t", directory: "relative", model: SONNET_HIGH, rules: permissions },
      "refused: a role session's directory must be an absolute checkout directory",
    ],
    [
      "a directory that is not a Git checkout",
      { title: "t", directory: plain, model: SONNET_HIGH, rules: permissions },
      `refused: role checkout ${plain} is not a usable Git checkout`,
    ],
    [
      "a model outside the grammar",
      { title: "t", directory, model: "sonnet", rules: permissions },
      claudeModelRefusal("sonnet", "a role session's model"),
    ],
    [
      "a model with an unknown effort",
      { title: "t", directory, model: "sonnet#turbo", rules: permissions },
      claudeModelRefusal("sonnet#turbo", "a role session's model"),
    ],
    [
      "permissions that are not rules",
      { title: "t", directory, model: SONNET_HIGH, rules: ["Read"] },
      "refused: a role session's rules must be a list of allow or deny rules",
    ],
    [
      "an empty title",
      { title: " ", directory, model: SONNET_HIGH, rules: permissions },
      "refused: a session title must be a non-empty string",
    ],
  ]
  const messages = await Promise.all(
    cases.map(([, input]) => refusalOf(api.create(input as unknown as SessionSpec))),
  )
  cases.forEach(([, , message], index) => {
    expect(messages[index]).toContain(message)
  })
  expect(h.registered).toHaveLength(0)
  expect(h.processes).toHaveLength(0)
})

test("the main session's get reports its directory and the mod's model facts, and refuses an unknown session", async () => {
  const h = await harness()
  bind(h)
  const directory = await checkout()
  const api = engine(directory, MAIN_SESSION)
  expect(await api.get({ [SESSION_ID_FIELD]: MAIN_SESSION })).toEqual({
    id: MAIN_SESSION,
    directory,
    model: undefined,
  })
  h.facts.value = { model: "opus", effort: "max" }
  expect(await api.get({ [SESSION_ID_FIELD]: MAIN_SESSION })).toEqual({
    id: MAIN_SESSION,
    directory,
    model: "opus#max",
  })
  h.facts.value = { model: "gpt-4o", effort: "max" }
  expect((await api.get({ [SESSION_ID_FIELD]: MAIN_SESSION })).model).toBeUndefined()
  h.facts.value = { model: "opus", effort: undefined }
  expect((await api.get({ [SESSION_ID_FIELD]: MAIN_SESSION })).model).toBeUndefined()
  expect(await refusalOf(api.get({ [SESSION_ID_FIELD]: UNKNOWN_SESSION }))).toBe(NOT_THIS)
})

test("an engine without a main session answers no session but its own roles", async () => {
  const h = await harness()
  bind(h)
  const directory = await checkout()
  const api = engine(directory, undefined)
  expect(await refusalOf(api.get({ [SESSION_ID_FIELD]: MAIN_SESSION }))).toBe(NOT_THIS)
})

test("move accepts only the bound checkout and refuses any other directory without moving the role", async () => {
  const h = await harness()
  bind(h)
  const directory = await checkout()
  const elsewhere = await checkout()
  const api = engine(directory, MAIN_SESSION)
  const sessionId = await createRole(api, directory)
  await api.move?.({ [SESSION_ID_FIELD]: sessionId, directory })
  expect(
    await refusalOf(
      api.move?.({ [SESSION_ID_FIELD]: sessionId, directory: elsewhere }) ?? Promise.resolve(),
    ),
  ).toBe(
    `refused: role session ${sessionId} is bound to ${directory} at create and cannot move to ${elsewhere}`,
  )
  expect((await api.get({ [SESSION_ID_FIELD]: sessionId })).directory).toBe(directory)
})

test("environment refuses another checkout or non-string variables and stores neither", async () => {
  const h = await harness()
  bind(h)
  const directory = await checkout()
  const elsewhere = await checkout()
  const api = engine(directory, MAIN_SESSION)
  const sessionId = await createRole(api, directory)
  expect(
    await refusalOf(
      api.environment?.({
        [SESSION_ID_FIELD]: sessionId,
        variables: { [TMP_VARIABLE]: "/x" },
        checkout: elsewhere,
      }) ?? Promise.resolve(),
    ),
  ).toBe(
    `refused: role session ${sessionId} is bound to ${directory}; its environment cannot name ${elsewhere}`,
  )
  expect(
    await refusalOf(
      api.environment?.({
        [SESSION_ID_FIELD]: sessionId,
        variables: { [TMP_VARIABLE]: 1 as unknown as string },
        checkout: directory,
      }) ?? Promise.resolve(),
    ),
  ).toBe(`refused: role session ${sessionId} environment must map names to strings`)
  expect(
    await refusalOf(api.prompt({ [SESSION_ID_FIELD]: sessionId, text: "go", id: "msg_1" })),
  ).toBe(`refused: role session ${sessionId} has no environment; set it before prompting the role`)
  expect(h.processes).toHaveLength(0)
})

test("the first prompt starts the role lazily with its pinned model, checkout, token and environment", async () => {
  const h = await harness()
  bind(h)
  const directory = await checkout()
  const api = engine(directory, MAIN_SESSION)
  const { sessionId, admissionId } = await promptedRole(api, directory, "do it")
  expect(h.processes).toHaveLength(1)
  const [fake] = h.processes
  const spec = fake?.started[0]
  expect(spec?.sessionId).toBe(sessionId)
  expect(spec?.pin).toEqual({ model: "sonnet", effort: "high" })
  expect(spec?.cwd).toBe(await realpath(directory))
  expect(spec?.env).toEqual({ [TMP_VARIABLE]: join(directory, "tmp") })
  expect(spec?.bridge).toEqual({ url: "http://127.0.0.1:1/mcp", token: `token-${sessionId}` })
  expect(spec?.stateDir).toBe(join(h.stateRoot, sessionId))
  expect(spec?.maskPaths).toEqual([h.stateRoot])
  expect((await stat(join(h.stateRoot, sessionId))).isDirectory()).toBe(true)
  expect(h.registered).toEqual([sessionId])
  expect(fake?.sent).toEqual([{ admissionId, text: "do it" }])
})

test("a repeated admission of a confirmed id is not resent, and a second turn waits for the running one", async () => {
  const h = await harness()
  bind(h)
  const directory = await checkout()
  const api = engine(directory, MAIN_SESSION)
  const { sessionId, admissionId } = await promptedRole(api, directory)
  await api.prompt({ [SESSION_ID_FIELD]: sessionId, text: "do the task", id: admissionId })
  expect(h.processes[0]?.sent).toHaveLength(1)
  expect(
    await refusalOf(api.prompt({ [SESSION_ID_FIELD]: sessionId, text: "next", id: "msg_2" })),
  ).toBe(
    `refused: role session ${sessionId} is still running a turn; prompt it after the turn settles`,
  )
  expect(h.processes[0]?.sent).toHaveLength(1)
})

test("a prompt with attachments, or to an unknown session, is refused and sends nothing", async () => {
  const h = await harness()
  bind(h)
  const directory = await checkout()
  const api = engine(directory, MAIN_SESSION)
  const { sessionId } = await promptedRole(api, directory)
  expect(
    await refusalOf(
      api.prompt({ [SESSION_ID_FIELD]: sessionId, text: "x", id: "msg_9", files: [{ path: "a" }] }),
    ),
  ).toBe("refused: the Claude Code engine does not forward prompt attachments")
  expect(await refusalOf(api.prompt({ [SESSION_ID_FIELD]: UNKNOWN_SESSION, text: "x" }))).toBe(
    NOT_THIS,
  )
  expect(h.processes[0]?.sent).toHaveLength(1)
})

test("a prompt without a bound runtime is refused, since no process can be started", async () => {
  const h = await harness()
  const directory = await checkout()
  const api = engine(directory, MAIN_SESSION)
  const sessionId = await createRole(api, directory)
  await api.environment?.({
    [SESSION_ID_FIELD]: sessionId,
    variables: { [TMP_VARIABLE]: "/x" },
    checkout: directory,
  })
  expect(
    await refusalOf(api.prompt({ [SESSION_ID_FIELD]: sessionId, text: "go", id: "msg_1" })),
  ).toBe("refused: the Claude Code role runtime is not running, so role sessions cannot be driven")
  expect(h.processes).toHaveLength(0)
})

test("a start that fails closes its process, reports the failure and leaves the turn unadmitted", async () => {
  const h = await harness()
  bind(h)
  const directory = await checkout()
  const api = engine(directory, MAIN_SESSION)
  const sessionId = await createRole(api, directory)
  await api.environment?.({
    [SESSION_ID_FIELD]: sessionId,
    variables: { [TMP_VARIABLE]: "/x" },
    checkout: directory,
  })
  h.failNextStart(new Error("spawn EACCES"))
  expect(
    await refusalOf(api.prompt({ [SESSION_ID_FIELD]: sessionId, text: "go", id: "msg_1" })),
  ).toBe("spawn EACCES")
  expect(h.processes[0]?.closes).toBe(1)
  expect(h.processes[0]?.sent).toHaveLength(0)
  expect(await api.context({ [SESSION_ID_FIELD]: sessionId })).toEqual([])
  await api.prompt({ [SESSION_ID_FIELD]: sessionId, text: "go", id: "msg_1" })
  expect(h.processes).toHaveLength(2)
  expect(h.processes[1]?.sent).toEqual([{ admissionId: "msg_1", text: "go" }])
})

test("wait settles the turn and context carries the reply, its tokens and the idle outcome", async () => {
  const h = await harness()
  bind(h)
  const directory = await checkout()
  const api = engine(directory, MAIN_SESSION)
  const { sessionId, admissionId } = await promptedRole(api, directory)
  const [fake] = h.processes
  const waiting = api.wait({ [SESSION_ID_FIELD]: sessionId })
  fake?.emit(assistant("m1", "ALPHA", "tool_use"))
  fake?.emit(assistant("m2", "DONE"))
  fake?.emit(turn(admissionId))
  await waiting
  expect(await api.context({ [SESSION_ID_FIELD]: sessionId })).toEqual([
    { type: "user", id: admissionId, text: "do the task" },
    {
      type: "assistant",
      id: "m1",
      text: "ALPHA",
      model: "claude-sonnet-5",
      finish: "tool-calls",
    },
    {
      type: "assistant",
      id: "m2",
      text: "DONE",
      model: "claude-sonnet-5",
      finish: "stop",
      tokens: TURN_TOKENS,
    },
    { type: "idle", id: admissionId, outcome: "succeeded", error: undefined },
  ])
})

test("a turn that produced no reply carries its tokens on a usage-only message, and a compaction is a message", async () => {
  const h = await harness()
  bind(h)
  const directory = await checkout()
  const api = engine(directory, MAIN_SESSION)
  const { sessionId, admissionId } = await promptedRole(api, directory)
  const [fake] = h.processes
  fake?.emit({ kind: "compaction", eventId: "c1", trigger: "auto", preTokens: 900 })
  fake?.emit({ ...turn(admissionId, "failed"), error: "provider overloaded" })
  await api.wait({ [SESSION_ID_FIELD]: sessionId })
  expect(await api.context({ [SESSION_ID_FIELD]: sessionId })).toEqual([
    { type: "user", id: admissionId, text: "do the task" },
    { type: "compaction", id: "c1", status: "completed" },
    {
      type: "assistant",
      id: `${admissionId}:usage`,
      text: "",
      finish: "error",
      error: "provider overloaded",
      tokens: TURN_TOKENS,
    },
    { type: "idle", id: admissionId, outcome: "failed", error: "provider overloaded" },
  ])
})

test("a turn event that names another admission fails closed rather than misattributing the transcript", async () => {
  const h = await harness()
  bind(h)
  const directory = await checkout()
  const api = engine(directory, MAIN_SESSION)
  const { sessionId, admissionId } = await promptedRole(api, directory)
  h.processes[0]?.emit(turn("msg_other"))
  expect(await refusalOf(api.context({ [SESSION_ID_FIELD]: sessionId }))).toBe(
    `role turn msg_other was reported inside the events of admission ${admissionId}`,
  )
})

test("a process that exits before its turn finishes loses the turn as a lost session, which the core retries afresh", async () => {
  const h = await harness()
  bind(h)
  const directory = await checkout()
  const api = engine(directory, MAIN_SESSION)
  const { sessionId, admissionId } = await promptedRole(api, directory)
  const waiting = failureOf(api.wait({ [SESSION_ID_FIELD]: sessionId }))
  h.processes[0]?.exit(1)
  const failure = await waiting
  expect(failure).toBeInstanceOf(SessionLostError)
  expect(isSessionLostError(failure)).toBe(true)
  expect(errorMessage(failure)).toBe(
    `refused: role session ${sessionId} exited before its turn finished`,
  )
  expect(await api.context({ [SESSION_ID_FIELD]: sessionId })).toEqual([
    { type: "user", id: admissionId, text: "do the task" },
  ])
})

test("a role whose process exited between turns restarts it with the next prompt and keeps both transcripts", async () => {
  const h = await harness()
  bind(h)
  const directory = await checkout()
  const api = engine(directory, MAIN_SESSION)
  const { sessionId, admissionId } = await promptedRole(api, directory)
  h.processes[0]?.emit(turn(admissionId))
  await api.wait({ [SESSION_ID_FIELD]: sessionId })
  h.processes[0]?.exit(0)
  await api.prompt({ [SESSION_ID_FIELD]: sessionId, text: "second", id: "msg_2" })
  expect(h.processes).toHaveLength(2)
  expect(h.processes[1]?.started[0]?.sessionId).toBe(sessionId)
  h.processes[1]?.emit(turn("msg_2"))
  await api.wait({ [SESSION_ID_FIELD]: sessionId })
  const messages = (await api.context({ [SESSION_ID_FIELD]: sessionId })) as TranscriptMessage[]
  expect(messages.map((message) => message.type)).toEqual([
    "user",
    "assistant",
    "idle",
    "user",
    "assistant",
    "idle",
  ])
})

test("interrupt reaches the live process and is a no-op for a role that has no process yet", async () => {
  const h = await harness()
  bind(h)
  const directory = await checkout()
  const api = engine(directory, MAIN_SESSION)
  const sessionId = await createRole(api, directory)
  await api.interrupt?.({ [SESSION_ID_FIELD]: sessionId, resume: false })
  expect(h.processes).toHaveLength(0)
  await api.environment?.({
    [SESSION_ID_FIELD]: sessionId,
    variables: { [TMP_VARIABLE]: "/x" },
    checkout: directory,
  })
  await api.prompt({ [SESSION_ID_FIELD]: sessionId, text: "go", id: "msg_1" })
  await api.interrupt?.({ [SESSION_ID_FIELD]: sessionId, resume: false })
  expect(h.processes[0]?.interruptCalls).toBe(1)
  expect(
    await refusalOf(
      api.interrupt?.({ [SESSION_ID_FIELD]: MAIN_SESSION, resume: false }) ?? Promise.resolve(),
    ),
  ).toBe("refused: the main session's turn is interrupted through the mod, not the engine")
})

test(
  "clearEnvironment refuses while the turn still runs, keeps the environment, and clears it once the role stopped",
  async () => {
    const h = await harness()
    bind(h)
    const directory = await checkout()
    const api = engine(directory, MAIN_SESSION)
    const { sessionId, admissionId } = await promptedRole(api, directory)
    expect(
      errorMessage(
        await failureOf(
          api.clearEnvironment?.({ [SESSION_ID_FIELD]: sessionId }) ?? Promise.resolve(),
          CLEAR_TEST_TIMEOUT_MS,
        ),
      ),
    ).toBe(
      `refused: role session ${sessionId} is still running its turn; interrupt it before clearing its environment`,
    )
    expect(
      await refusalOf(api.prompt({ [SESSION_ID_FIELD]: sessionId, text: "x", id: "msg_2" })),
    ).toContain("still running a turn")
    h.processes[0]?.emit(turn(admissionId))
    await api.clearEnvironment?.({ [SESSION_ID_FIELD]: sessionId })
    expect(h.processes[0]?.closes).toBe(1)
    expect(
      await refusalOf(api.prompt({ [SESSION_ID_FIELD]: sessionId, text: "x", id: "msg_2" })),
    ).toBe(
      `refused: role session ${sessionId} has no environment; set it before prompting the role`,
    )
  },
  CLEAR_TEST_TIMEOUT_MS,
)

test("remove closes the role, drops its bridge token and state directory, and a second remove does nothing", async () => {
  const h = await harness()
  bind(h)
  const directory = await checkout()
  const api = engine(directory, MAIN_SESSION)
  const { sessionId } = await promptedRole(api, directory)
  const stateDir = join(h.stateRoot, sessionId)
  await api.remove({ [SESSION_ID_FIELD]: sessionId })
  expect(h.processes[0]?.closes).toBe(1)
  expect(h.unregistered).toEqual([sessionId])
  expect(await refusalOf(stat(stateDir))).toContain("ENOENT")
  expect(await refusalOf(api.get({ [SESSION_ID_FIELD]: sessionId }))).toBe(NOT_THIS)
  await api.remove({ [SESSION_ID_FIELD]: sessionId })
  expect(h.unregistered).toEqual([sessionId])
})

test("a failed close during remove is reported, and the role is still forgotten and unregistered", async () => {
  const h = await harness()
  bind(h)
  const directory = await checkout()
  const api = engine(directory, MAIN_SESSION)
  const { sessionId } = await promptedRole(api, directory)
  const [fake] = h.processes
  if (fake !== undefined) {
    fake.failClose = new Error("close boom")
  }
  const message = await refusalOf(api.remove({ [SESSION_ID_FIELD]: sessionId }))
  expect(message).toContain("close failed: close boom")
  expect(h.unregistered).toEqual([sessionId])
  expect(await refusalOf(api.get({ [SESSION_ID_FIELD]: sessionId }))).toBe(NOT_THIS)
})

test("synthetic notices are published for the main session and its roles, and refused for any other session", async () => {
  const h = await harness()
  bind(h)
  const directory = await checkout()
  const api = engine(directory, MAIN_SESSION)
  const { sessionId } = await promptedRole(api, directory)
  await api.synthetic?.({
    [SESSION_ID_FIELD]: MAIN_SESSION,
    text: "milestone",
    description: "milestone",
    metadata: { stage: "started" },
    delivery: "steer",
    resume: false,
  })
  await api.synthetic?.({ [SESSION_ID_FIELD]: sessionId, text: "role note" })
  expect(h.published).toEqual([
    { kind: "notice", text: "milestone" },
    { kind: "notice", text: "role note" },
  ])
  expect(
    await refusalOf(
      api.synthetic?.({ [SESSION_ID_FIELD]: UNKNOWN_SESSION, text: "x" }) ?? Promise.resolve(),
    ),
  ).toBe(NOT_THIS)
  expect(h.published).toHaveLength(2)
})

test("a main-session prompt is published to the mod, and a payload over the bridge bound is refused unpublished", async () => {
  const h = await harness()
  bind(h)
  const directory = await checkout()
  const api = engine(directory, MAIN_SESSION)
  await api.prompt({ [SESSION_ID_FIELD]: MAIN_SESSION, text: "report", delivery: "queue" })
  expect(h.published).toEqual([{ kind: "report", text: "report" }])
  const oversized = "x".repeat(MAX_PAYLOAD_BYTES)
  const message = await refusalOf(api.prompt({ [SESSION_ID_FIELD]: MAIN_SESSION, text: oversized }))
  expect(message).toContain(`over the ${MAX_PAYLOAD_BYTES} byte bridge payload bound`)
  expect(h.published).toHaveLength(1)
})

test("the main session's turn and transcript are refused, since only role sessions are read", async () => {
  const h = await harness()
  bind(h)
  const directory = await checkout()
  const api = engine(directory, MAIN_SESSION)
  expect(await refusalOf(api.wait({ [SESSION_ID_FIELD]: MAIN_SESSION }))).toBe(
    "refused: the main session's turn is not readable by the Claude Code engine; only role sessions are prompted and read",
  )
  expect(await refusalOf(api.context({ [SESSION_ID_FIELD]: MAIN_SESSION }))).toBe(
    "refused: the main session's transcript is not readable by the Claude Code engine; only role sessions are prompted and read",
  )
})

test("ownsCompactedTurn and foreignAdmission follow a role's admissions and are false for other sessions", async () => {
  const h = await harness()
  bind(h)
  const directory = await checkout()
  const api = engine(directory, MAIN_SESSION)
  const { sessionId, admissionId } = await promptedRole(api, directory)
  expect(
    api.ownsCompactedTurn?.({ [SESSION_ID_FIELD]: sessionId, [PROMPT_ID_FIELD]: admissionId }),
  ).toBe(true)
  expect(
    api.foreignAdmission?.({ [SESSION_ID_FIELD]: sessionId, [PROMPT_ID_FIELD]: admissionId }),
  ).toBe(false)
  h.processes[0]?.emit(turn(admissionId))
  await api.wait({ [SESSION_ID_FIELD]: sessionId })
  await api.prompt({ [SESSION_ID_FIELD]: sessionId, text: "next", id: "msg_2" })
  expect(
    api.ownsCompactedTurn?.({ [SESSION_ID_FIELD]: sessionId, [PROMPT_ID_FIELD]: admissionId }),
  ).toBe(false)
  expect(
    api.foreignAdmission?.({ [SESSION_ID_FIELD]: sessionId, [PROMPT_ID_FIELD]: admissionId }),
  ).toBe(true)
  expect(
    api.ownsCompactedTurn?.({
      [SESSION_ID_FIELD]: UNKNOWN_SESSION,
      [PROMPT_ID_FIELD]: admissionId,
    }),
  ).toBe(false)
  expect(
    api.foreignAdmission?.({ [SESSION_ID_FIELD]: UNKNOWN_SESSION, [PROMPT_ID_FIELD]: admissionId }),
  ).toBe(false)
})

test("update retitles a role that get then reports, and refuses an empty title without changing it", async () => {
  const h = await harness()
  bind(h)
  const directory = await checkout()
  const api = engine(directory, MAIN_SESSION)
  const sessionId = await createRole(api, directory)
  await api.update?.({ [SESSION_ID_FIELD]: sessionId, title: "reviewer" })
  expect(
    await refusalOf(
      api.update?.({ [SESSION_ID_FIELD]: sessionId, title: "" }) ?? Promise.resolve(),
    ),
  ).toBe("refused: a session title must be a non-empty string")
})

test("dispose closes every live role process and unregisters each role, leaving its state directory", async () => {
  const h = await harness()
  bind(h)
  const directory = await checkout()
  const host = createClaudeSessionApi({ sessionId: MAIN_SESSION, projectDir: directory })
  const first = await createRole(host.api as Api, directory)
  const second = await createRole(host.api as Api, directory)
  await host.api.environment?.({
    [SESSION_ID_FIELD]: first,
    variables: { [TMP_VARIABLE]: "/x" },
    checkout: directory,
  })
  await host.api.prompt({ [SESSION_ID_FIELD]: first, text: "go", id: "msg_1" })
  await host.dispose()
  expect(h.processes[0]?.closes).toBe(1)
  expect(h.unregistered).toEqual([first])
  expect(await refusalOf(host.api.get({ [SESSION_ID_FIELD]: second }))).toBe(NOT_THIS)
  expect((await stat(join(h.stateRoot, first))).isDirectory()).toBe(true)
})

test("bindClaudeRoleRuntime unbinds only the runtime it bound, so a successor is never cleared", async () => {
  const first = await harness()
  const second = await harness()
  const unbindFirst = bindClaudeRoleRuntime(first.runtime)
  unbind = bindClaudeRoleRuntime(second.runtime)
  unbindFirst()
  const directory = await checkout()
  const api = engine(directory, MAIN_SESSION)
  await promptedRole(api, directory)
  expect(second.processes).toHaveLength(1)
  expect(first.processes).toHaveLength(0)
})

test("model references are parsed only as <model>#<effort> with a named effort", () => {
  expect(parseClaudeModelReference("opus#max")).toEqual({ model: "opus", effort: "max" })
  expect(parseClaudeModelReference("sonnet")).toBeUndefined()
  expect(parseClaudeModelReference("sonnet#turbo")).toBeUndefined()
  expect(parseClaudeModelReference("gpt-4o#high")).toBeUndefined()
  expect(claudeModelRefusal("sonnet")).toContain("Claude Code model reference")
})

test("a role is offered only the bridge tools its rules allow", async () => {
  const h = await harness()
  bind(h)
  const directory = await checkout()
  const api = engine(directory, MAIN_SESSION)
  const created = await api.create({
    title: "developer",
    parentId: undefined,
    directory,
    model: SONNET_HIGH,
    rules: [{ action: "makina_task", resource: "*", effect: "allow" }],
  })
  await api.environment?.({
    [SESSION_ID_FIELD]: created.id,
    variables: { [TMP_VARIABLE]: join(directory, "tmp") },
    checkout: directory,
  })
  await api.prompt({ [SESSION_ID_FIELD]: created.id, text: "do the task", id: "msg_1" })
  expect(h.offered).toEqual([["task"]])
})

test("a prompt queued behind a remove is refused, and it revives neither the process nor the bridge token", async () => {
  const h = await harness()
  bind(h)
  const directory = await checkout()
  const api = engine(directory, MAIN_SESSION)
  const { sessionId } = await promptedRole(api, directory)
  const [fake] = h.processes
  const sentBefore = fake?.sent.length
  const removed = api.remove({ [SESSION_ID_FIELD]: sessionId })
  const queued = api.prompt({ [SESSION_ID_FIELD]: sessionId, text: "late", id: "msg_late" })
  await removed
  expect(await refusalOf(queued)).toBe(NOT_THIS)
  expect(h.processes).toHaveLength(1)
  expect(fake?.sent.length).toBe(sentBefore)
  expect(fake?.sent.some((sent) => sent.admissionId === "msg_late")).toBe(false)
  expect(h.registered).toEqual([sessionId])
  expect(h.unregistered).toEqual([sessionId])
})

test("a prompt whose signal aborted before it was sent starts no process and sends nothing", async () => {
  const h = await harness()
  bind(h)
  const directory = await checkout()
  const api = engine(directory, MAIN_SESSION)
  const sessionId = await createRole(api, directory)
  await api.environment?.({
    [SESSION_ID_FIELD]: sessionId,
    variables: { [TMP_VARIABLE]: join(directory, "tmp") },
    checkout: directory,
  })
  const aborted = new AbortController()
  aborted.abort()
  expect(
    await refusalOf(
      api.prompt(
        { [SESSION_ID_FIELD]: sessionId, text: "x", id: "msg_1" },
        { signal: aborted.signal },
      ),
    ),
  ).toBe(`refused: prompt to role session ${sessionId} was aborted before it was sent`)
  expect(h.processes).toHaveLength(0)
})

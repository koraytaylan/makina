/**
 * The two host adapters the Phase 6 parity suite drives the same core through. The OpenCode host maps a
 * native session fake through `neutralView`; the second host binds `createClaudeSessionApi` to a fake
 * role runtime. `parityLifecycle` owns the per-file environment, scratch directories and cleanup.
 */
import { afterEach, beforeEach } from "bun:test"
import { createClaudeSessionApi } from "../src/claude/sessionApi.ts"
import { settleAll } from "../src/dispose.ts"
import { PROVIDER_ID_KEY } from "../src/externalKeys.ts"
import { promptAndExtract } from "../src/promptTurn.ts"
import { PROVIDER_TRANSPORT_ERROR_TYPE } from "../src/sessionFailure.ts"
import type { SessionApi } from "../src/sessions.ts"
import { failureOf } from "./claudeRoleLifecycleFixtures.ts"
import {
  type Api,
  apiFailure,
  bind,
  environmentedRole,
  type Harness,
  harness,
  turn,
  unbindHarnessRuntime,
} from "./claudeSessionApiHarness.ts"
import { assignEnv, captureEnv } from "./env.ts"
import { scratchDirectories } from "./execution.ts"
import { API_FAILURE_TEXT } from "./fixtures/claudeStubRecords.ts"
import { neutralView } from "./neutralSession.ts"
import {
  approvalFixture,
  MAIN_CHAT,
  MAIN_EFFORT,
  MAIN_MODEL,
  MAIN_SESSION_REF,
  OPENCODE,
  planRepository,
  SECOND_HOST,
} from "./parityFixtures.ts"
import { pollUntil } from "./timing.ts"

/** Core-facing calls a scenario asserts on, counted the same way on both hosts. */
interface CoreCalls {
  creates: number
  notices: number
}

/** One host under test: its core-facing session API, its project, and its host-observable effects. */
interface Hosted {
  readonly name: string
  readonly root: string
  readonly api: SessionApi
  readonly calls: CoreCalls
  /** Main-chat records the host delivered, with the delivery mode only the OpenCode host carries. */
  readonly mainChat: () => Array<{ text: string; delivery?: unknown; kind?: string }>
  /** Reads the main session's transcript, resolving with its messages or rejecting with the host's refusal. */
  readonly readMainTranscript: () => Promise<unknown>
  /** Sends a prompt with a file attachment and reports whether the host accepted it or why it refused. */
  readonly attachmentOutcome: () => Promise<string>
  /** Runs one role turn whose provider connection fails, and returns the error the core's turn rejects with. */
  readonly lostConnectionFailure: () => Promise<Error>
  readonly close: () => Promise<void>
}

/** Counts core-facing creates and notices while delegating every call unchanged. */
function counted(api: SessionApi, calls: CoreCalls): SessionApi {
  return {
    ...api,
    create: (spec, options) => {
      calls.creates += 1
      return api.create(spec, options)
    },
    synthetic: (input) => {
      calls.notices += 1
      return api.synthetic?.(input) ?? Promise.resolve()
    },
  }
}

/** Replaces the core's main-chat prompt with a rejection, as an unreachable main session would. */
function rejectingPrompt(api: SessionApi, error: Error): SessionApi {
  return { ...api, prompt: () => Promise.reject(error) }
}

/** The API as given, or with its prompt rejecting when a scenario injects a failure. */
function admitting(api: SessionApi, rejectWith: Error | undefined): SessionApi {
  if (rejectWith === undefined) {
    return api
  }
  return rejectingPrompt(api, rejectWith)
}

/** The text records of a host's bridge payloads, skipping payloads that carry no text. */
function reportedRecords(payloads: Harness["published"]): Array<{ text: string; kind?: string }> {
  const records: Array<{ text: string; kind?: string }> = []
  for (const payload of payloads) {
    if ("text" in payload) {
      records.push({ text: String(payload.text), kind: payload.kind })
    }
  }
  return records
}

const ATTACHMENT_INPUT = {
  ...MAIN_SESSION_REF,
  text: "see the attachment",
  id: "msg_attach",
  files: [{ type: "file", path: "notes.md" }],
}

/** Sends the attachment prompt through `api` and reports its outcome as text. */
async function attachmentResult(api: SessionApi): Promise<string> {
  try {
    await api.prompt(ATTACHMENT_INPUT as never)
    return "accepted"
  } catch (error) {
    return (error as Error).message
  }
}

const SEND_POLL_BUDGET = { attempts: 200, intervalMs: 5 }

/** The core's one role turn of a lost-connection scenario, with no retry that could resubmit it. */
function roleTurn(api: SessionApi, sessionId: string): Promise<Error> {
  return failureOf(promptAndExtract(api, sessionId, "do the task", { retries: 0, backoffMs: 1 }))
}

/** A native role session whose admitted turn ended with a provider transport failure. */
function openCodeLostConnection(): Promise<Error> {
  const error = { type: PROVIDER_TRANSPORT_ERROR_TYPE, message: API_FAILURE_TEXT }
  let transcript: unknown[] = []
  const native = {
    context: () => Promise.resolve(transcript),
    prompt: () => {
      transcript = [
        { id: "admitted", type: "user", text: "do the task" },
        { id: "failed", type: "assistant", text: "", finish: "error", error },
        { id: "settled", type: "idle", outcome: "failed", error },
      ]
      return Promise.resolve({ id: "admitted" })
    },
    wait: () => Promise.resolve(),
  }
  return roleTurn(neutralView(native as never), "child-role")
}

/** A second-host role whose process writes the API failure record of a refused connection. */
async function secondHostLostConnection(h: Harness, api: Api, root: string): Promise<Error> {
  const failing = roleTurn(api, await environmentedRole(api, root))
  await pollUntil(() => (h.processes[0]?.sent.length ?? 0) > 0, SEND_POLL_BUDGET)
  const [fake] = h.processes
  fake?.emit(apiFailure())
  fake?.emit({
    ...turn(fake.sent[0]?.admissionId ?? "", "failed"),
    error: API_FAILURE_TEXT,
  })
  return failing
}

/** The OpenCode host: a native session fake mapped through the adapter's neutral view. */
function openCodeHost(root: string, rejectWith?: Error): Hosted {
  const calls: CoreCalls = { creates: 0, notices: 0 }
  const delivered: Array<{ text: string; delivery?: unknown }> = []
  const native = {
    create: () => Promise.resolve({ id: `child-${calls.creates}` }),
    get: () =>
      Promise.resolve({
        location: { directory: root },
        model: { [PROVIDER_ID_KEY]: "test", id: "parent-model", variant: "high" },
      }),
    context: () => Promise.resolve([{ id: "m1", type: "user", text: "earlier turn" }]),
    prompt: (input: { text?: string; delivery?: unknown }) => {
      delivered.push({ text: String(input.text ?? ""), delivery: input.delivery })
      return Promise.resolve({})
    },
    synthetic: () => Promise.resolve(),
  }
  const core = neutralView(native as never)
  const api = counted(admitting(core, rejectWith), calls)
  return {
    name: OPENCODE,
    root,
    api,
    calls,
    mainChat: () => delivered,
    readMainTranscript: () => core.context(MAIN_SESSION_REF),
    attachmentOutcome: () => attachmentResult(core),
    lostConnectionFailure: openCodeLostConnection,
    close: () => Promise.resolve(),
  }
}

/** The second host: the engine's session API over a fake role runtime, observed at its bridge. */
function secondHost(h: Harness, root: string, rejectWith?: Error): Hosted {
  const calls: CoreCalls = { creates: 0, notices: 0 }
  const engine = createClaudeSessionApi({ sessionId: MAIN_CHAT, projectDir: root })
  const api = counted(admitting(engine.api, rejectWith), calls)
  return {
    name: SECOND_HOST,
    root,
    api,
    calls,
    mainChat: () => reportedRecords(h.published),
    readMainTranscript: () => engine.api.context(MAIN_SESSION_REF),
    attachmentOutcome: () => attachmentResult(engine.api),
    lostConnectionFailure: () => secondHostLostConnection(h, engine.api as Api, root),
    close: () => engine.dispose(),
  }
}

/**
 * Registers the per-file environment hooks (draft staging, state home, cleanup) and returns the
 * factories a parity test file builds its hosts and repositories with. Call it once at file scope.
 */
function parityLifecycle(): {
  hostFor: (name: string, proof: boolean, rejectWith?: Error) => Promise<Hosted>
  approvalRoot: () => Promise<string>
} {
  const restoreEnv = captureEnv(["MAKINA_DRAFTS_DIR", "XDG_STATE_HOME"])
  const repositories = scratchDirectories("parity-repo-")
  const stagingScratch = scratchDirectories("parity-drafts-")
  const stateScratch = scratchDirectories("parity-state-")
  const hosted: Hosted[] = []
  let bound = false

  beforeEach(async () => {
    assignEnv("MAKINA_DRAFTS_DIR", await stagingScratch())
    assignEnv("XDG_STATE_HOME", await stateScratch())
  })

  afterEach(async () => {
    if (bound) {
      unbindHarnessRuntime()
      bound = false
    }
    await settleAll(
      hosted.splice(0).map((host) => host.close()),
      "parity host cleanup failed",
    )
    restoreEnv()
  })

  return {
    async hostFor(name, proof, rejectWith) {
      const root = await repositories()
      await planRepository(root, proof)
      let host: Hosted
      if (name === OPENCODE) {
        host = openCodeHost(root, rejectWith)
      } else {
        const h = await harness(stateScratch)
        h.facts.value = { model: MAIN_MODEL, effort: MAIN_EFFORT }
        bind(h)
        bound = true
        host = secondHost(h, root, rejectWith)
      }
      hosted.push(host)
      return host
    },
    async approvalRoot() {
      const root = await repositories()
      await approvalFixture(root)
      return root
    },
  }
}

export type { CoreCalls, Hosted }
export { openCodeHost, parityLifecycle, secondHost }

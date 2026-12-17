/**
 * The two host adapters the Phase 6 parity suite drives the same core through. The OpenCode host maps a
 * native session fake through `neutralView`; the second host binds `createClaudeSessionApi` to the
 * driver of role agents over a fake mod. `parityLifecycle` owns the per-file environment, scratch directories and cleanup.
 */
import { afterEach, beforeEach } from "bun:test"
import { writeFile } from "node:fs/promises"
import { join } from "node:path"
import { createClaudeSessionApi } from "@makina/claude/sessionApi.ts"
import {
  type AgentHarness,
  agentHarness,
  agentRole,
  promptedAgent,
  spawnedAgent,
} from "@makina/claude/test/claudeRoleAgentHarness.ts"
import { failureOf } from "@makina/claude/test/claudeRoleLifecycleFixtures.ts"
import type { Api } from "@makina/claude/test/claudeSessionApiHarness.ts"
import { API_FAILURE_TEXT } from "@makina/claude/test/fixtures/claudeStubRecords.ts"
import {
  approvalFixture,
  MAIN_CHAT,
  MAIN_EFFORT,
  MAIN_MODEL,
  MAIN_SESSION_REF,
  OPENCODE,
  planRepository,
  SECOND_HOST,
} from "@makina/claude/test/parityFixtures.ts"
import { settleAll } from "@makina/core/dispose.ts"
import {
  API_ERROR_STATUS_KEY,
  IS_API_ERROR_MESSAGE_KEY,
  PROVIDER_ID_KEY,
  SESSION_ID_FIELD,
} from "@makina/core/externalKeys.ts"
import { promptAndExtract } from "@makina/core/promptTurn.ts"
import { PROVIDER_TRANSPORT_ERROR_TYPE } from "@makina/core/sessionFailure.ts"
import type { SessionApi } from "@makina/core/sessions.ts"
import { assignEnv, captureEnv } from "@makina/core/test/env.ts"
import { scratchDirectories } from "@makina/core/test/execution.ts"
import { neutralView } from "@makina/opencode/test/neutralSession.ts"

/** The kind of API failure a refused connection is recorded with. */
const SERVER_ERROR_KIND = "server_error"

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
  /** Without a status the provider connection was lost. */
  readonly providerFailure: (status?: number) => Promise<Error>
  /** Admits one role turn and answers how many background agents the host then runs for it. */
  readonly agentsOfRoleTurn: () => Promise<number>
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
function reportedRecords(
  payloads: AgentHarness["published"],
): Array<{ text: string; kind?: string }> {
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

/** The core's one role turn, with no retry that could resubmit it. */
function roleTurn(api: SessionApi, sessionId: string): Promise<Error> {
  return failureOf(promptAndExtract(api, sessionId, "do the task", { retries: 0, backoffMs: 1 }))
}

/** A native role session whose admitted turn ended with a provider failure. */
function openCodeProviderFailure(status?: number): Promise<Error> {
  const transport = status === undefined && { type: PROVIDER_TRANSPORT_ERROR_TYPE }
  const error = { ...transport, status, message: API_FAILURE_TEXT }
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

/** A second-host role whose agent's transcript ends on an API failure record. */
async function secondHostProviderFailure(
  h: AgentHarness,
  api: Api,
  root: string,
  status?: number,
): Promise<Error> {
  const hosted = { ...h, api, checkout: root }
  const failing = roleTurn(api, await agentRole(hosted))
  const agent = await spawnedAgent(hosted)
  const transcript = join(h.stateRoot, "agent-transcript.jsonl")
  const record = {
    [IS_API_ERROR_MESSAGE_KEY]: true,
    [API_ERROR_STATUS_KEY]: status,
    error: SERVER_ERROR_KIND,
  }
  await writeFile(transcript, `${JSON.stringify(record)}\n`)
  h.mod.endTurn(agent.id, { reason: "error", text: API_FAILURE_TEXT, usage: null, transcript })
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
    providerFailure: openCodeProviderFailure,
    agentsOfRoleTurn: async () => {
      await core.prompt({ [SESSION_ID_FIELD]: "child-role", text: "do the task", id: "msg_role" })
      return 0
    },
    close: () => Promise.resolve(),
  }
}

/** The second host: the engine's session API over role agents and a fake mod, observed at its bridge. */
function secondHost(h: AgentHarness, root: string, rejectWith?: Error): Hosted {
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
    providerFailure: (status) => secondHostProviderFailure(h, engine.api as Api, root, status),
    agentsOfRoleTurn: async () => {
      const hosted = { ...h, api: engine.api as Api, checkout: root }
      await promptedAgent(hosted, await agentRole(hosted))
      return h.mod.agents.length
    },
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
  const bound: AgentHarness[] = []

  beforeEach(async () => {
    assignEnv("MAKINA_DRAFTS_DIR", await stagingScratch())
    assignEnv("XDG_STATE_HOME", await stateScratch())
  })

  afterEach(async () => {
    for (const h of bound.splice(0)) {
      h.agents.close()
      h.unbind()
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
        const h = await agentHarness(stateScratch, {
          facts: { model: MAIN_MODEL, effort: MAIN_EFFORT },
        })
        bound.push(h)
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

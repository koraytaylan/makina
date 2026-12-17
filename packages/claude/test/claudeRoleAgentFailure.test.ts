import { afterEach, expect, test } from "bun:test"
import { writeFile } from "node:fs/promises"
import { join } from "node:path"
import { API_ERROR_STATUS_KEY, IS_API_ERROR_MESSAGE_KEY } from "@makina/core/externalKeys.ts"
import { promptAndExtract } from "@makina/core/promptTurn.ts"
import { mapSequentially } from "@makina/core/sequential.ts"
import { SessionLostError } from "@makina/core/sessionLostError.ts"
import { SessionNoReplyError } from "@makina/core/sessionNoReplyError.ts"
import { SessionTransportError } from "@makina/core/sessionTransportError.ts"
import { SessionTurnError } from "@makina/core/sessionTurnError.ts"
import { scratchDirectories } from "@makina/core/test/execution.ts"
import { pollUntil, within } from "@makina/core/test/timing.ts"
import { SESSION_ID_FIELD } from "../src/contract.ts"
import { agentProviderFailure } from "../src/roleAgentFailure.ts"
import { FakeMod, type FakeTurnEnd, PLAIN_USAGE } from "./claudeFakeMod.ts"
import {
  type AgentHarness,
  agentHarness,
  agentRole,
  spawnedAgent,
} from "./claudeRoleAgentHarness.ts"

/** The failure statuses a provider answers with. */
const BAD_REQUEST_STATUS = 400
const RATE_LIMIT_STATUS = 429
const SERVER_FAILURE_STATUS = 500
const OVERLOADED_STATUS = 529
const ANSWERED_STATUSES = [
  BAD_REQUEST_STATUS,
  RATE_LIMIT_STATUS,
  SERVER_FAILURE_STATUS,
  OVERLOADED_STATUS,
]
/** A reply that takes more than one part. */
const LONG_REPLY_UNITS = 100_000
/** Long enough for the list to be read a few times. */
const LOOKS_MS = 40
/** How long a test waits for another look at the list: about five seconds. */
const LOOK_POLL = { attempts: 500, intervalMs: 10 }
/** More failed reads of the list than `LOOKS_MS` can spend. */
const FAILED_LOOKS = 200

const scratch = scratchDirectories("claude-role-agent-failure-")
const harnesses: AgentHarness[] = []

afterEach(() => {
  for (const h of harnesses.splice(0)) {
    h.agents.close()
    h.unbind()
  }
})

async function harness(options?: Parameters<typeof agentHarness>[1]) {
  const h = await agentHarness(scratch, options)
  harnesses.push(h)
  return h
}

/** The core's one turn on a fresh role, with the agent's turn ended by `end`; its reply, or what it threw. */
async function coreTurn(h: AgentHarness, end: FakeTurnEnd): Promise<unknown> {
  const sessionId = await agentRole(h)
  const turn = promptAndExtract(h.api, sessionId, "do it", {
    retries: 0,
    backoffMs: 1,
  }).catch((error: unknown) => error)
  const agent = await spawnedAgent(h, h.mod.agents.length + 1)
  h.mod.endTurn(agent.id, end)
  return within(turn, "the core's turn")
}

/** A transcript whose last API failure record has `status`, ended by `kind`. */
async function transcriptOf(status: unknown, kind = "server_error"): Promise<string> {
  const path = join(await scratch(), "agent-a.jsonl")
  const record = { [IS_API_ERROR_MESSAGE_KEY]: true, [API_ERROR_STATUS_KEY]: status, error: kind }
  await writeFile(path, `{"type":"user"}\n${JSON.stringify(record)}\n`)
  return path
}

test("a server error nothing answered is a lost connection, which the core restarts in a fresh session", async () => {
  const h = await harness()
  const transcript = await transcriptOf(null)
  const error = await coreTurn(h, {
    reason: "error",
    text: "API Error: Connection refused",
    usage: null,
    transcript,
  })
  expect(error).toBeInstanceOf(SessionTransportError)
  expect((error as Error).message).toContain("Connection refused")
})

test("a lost connection is told even when the failed turn's text could not be read", async () => {
  const h = await harness()
  const transcript = await transcriptOf(null)
  const error = await coreTurn(h, { reason: "error", unread: "denied", usage: null, transcript })
  expect(error).toBeInstanceOf(SessionTransportError)
})

test("an error the provider answered is permanent for the conversation", async () => {
  const h = await harness()
  const errors = await mapSequentially(ANSWERED_STATUSES, async (status) =>
    coreTurn(h, {
      reason: "error",
      text: `API Error: ${status}`,
      usage: null,
      transcript: await transcriptOf(status),
    }),
  )
  for (const error of errors) {
    expect(error).toBeInstanceOf(SessionTurnError)
    expect(error).not.toBeInstanceOf(SessionTransportError)
  }
})

test("an API failure of another kind with no status is no lost connection", async () => {
  const path = await transcriptOf(null, "rate_limit")
  expect(await agentProviderFailure(path, "rate limited")).toBe("rate limited")
})

test("a missing, unreadable or malformed status cannot turn prose into a provider rejection", async () => {
  const h = await harness()
  const missing = join(await scratch(), "agent-gone.jsonl")
  const directory = await scratch()
  const unknown = { reason: "error", text: "API Error: HTTP 402", usage: null } as const
  const errors = await mapSequentially(
    [undefined, missing, directory, await transcriptOf("402")],
    (transcript) => coreTurn(h, { ...unknown, ...(transcript && { transcript }) }),
  )
  for (const error of errors) {
    expect(error).toBeInstanceOf(SessionTurnError)
    expect((error as Error).message).toBe("session.failed: API Error: HTTP 402")
  }
})

test("the last API failure of a transcript decides, whatever came before it", async () => {
  const path = await transcriptOf(null)
  const answered = JSON.stringify({
    [IS_API_ERROR_MESSAGE_KEY]: true,
    [API_ERROR_STATUS_KEY]: SERVER_FAILURE_STATUS,
  })
  await writeFile(path, `${await Bun.file(path).text()}${answered}\n{"type":"attachment"}\n`)
  expect(await agentProviderFailure(path, "failed")).toEqual({
    status: SERVER_FAILURE_STATUS,
    message: "failed",
  })
})

test("a refusal is a failed turn", async () => {
  const h = await harness()
  const error = await coreTurn(h, { reason: "refusal", text: "declined", usage: null })
  expect(error).toBeInstanceOf(SessionTurnError)
  expect((error as Error).message).toContain("declined")
})

test("an abort this engine did not ask for is a lost session", async () => {
  const h = await harness()
  expect(await coreTurn(h, { reason: "aborted", usage: null })).toBeInstanceOf(SessionLostError)
})

test("an empty answer is no reply, so a max-turns end never reads as a report", async () => {
  const h = await harness()
  expect(await coreTurn(h, { text: "" })).toBeInstanceOf(SessionNoReplyError)
})

test("a reply with a gap is a failed turn, never a shorter reply", async () => {
  const h = await harness()
  const text = "x".repeat(LONG_REPLY_UNITS)
  const error = await coreTurn(h, { text, dropPart: 1 })
  expect(error).toBeInstanceOf(SessionTurnError)
  expect((error as Error).message).toContain("could not be read")
})

test("a reply the mod could not read is a failed turn naming why", async () => {
  const h = await harness()
  const error = await coreTurn(h, { text: "", unread: "the transcript is denied" })
  expect(error).toBeInstanceOf(SessionTurnError)
  expect((error as Error).message).toContain("the transcript is denied")
})

test("an answer from another model than the pin fails the turn, naming both", async () => {
  const h = await harness()
  const usage = { ...PLAIN_USAGE, model: "claude-opus-5" }
  const error = await coreTurn(h, { text: "report", usage })
  expect(error).toBeInstanceOf(SessionTurnError)
  expect((error as Error).message).toContain("sonnet")
  expect((error as Error).message).toContain("claude-opus-5")
})

test("a spawn on another model than the pin stops the agent and fails the turn, naming both", async () => {
  const h = await harness({ mod: new FakeMod({ spawnedModel: "claude-opus-5" }) })
  const sessionId = await agentRole(h)
  const error = await within(
    promptAndExtract(h.api, sessionId, "do it", {
      retries: 0,
      backoffMs: 1,
    }).catch((failure: unknown) => failure),
    "the core's turn",
  )
  expect(error).toBeInstanceOf(SessionTurnError)
  expect((error as Error).message).toContain("claude-opus-5")
  expect(h.mod.agents[0]?.status).toBe("killed")
})

test("an agent that ended with no word of its turn is lost, after two looks at the list", async () => {
  const h = await harness()
  const sessionId = await agentRole(h)
  await h.api.prompt({ [SESSION_ID_FIELD]: sessionId, text: "go", id: "msg_1" })
  const agent = await spawnedAgent(h)
  agent.status = "completed"
  const wait = h.api.wait({ [SESSION_ID_FIELD]: sessionId })
  await expect(within(wait, "the lost turn")).rejects.toBeInstanceOf(SessionLostError)
  expect(h.mod.requestsOf("role.list").length).toBeGreaterThanOrEqual(2)
})

test("an agent gone from the list is lost, and one still running is left alone", async () => {
  const h = await harness()
  const sessionId = await agentRole(h)
  await h.api.prompt({ [SESSION_ID_FIELD]: sessionId, text: "go", id: "msg_1" })
  const agent = await spawnedAgent(h)
  const lists = h.mod.requestsOf("role.list").length
  expect(await pollUntil(() => h.mod.requestsOf("role.list").length > lists, LOOK_POLL)).toBe(true)
  h.mod.agents.splice(h.mod.agents.indexOf(agent), 1)
  const wait = h.api.wait({ [SESSION_ID_FIELD]: sessionId })
  await expect(within(wait, "the lost turn")).rejects.toBeInstanceOf(SessionLostError)
})

test("a list that cannot be read proves nothing about a running turn", async () => {
  const h = await harness()
  const sessionId = await agentRole(h)
  await h.api.prompt({ [SESSION_ID_FIELD]: sessionId, text: "go", id: "msg_1" })
  const agent = await spawnedAgent(h)
  agent.status = "completed"
  const failing = Array.from({ length: FAILED_LOOKS }, () => new Error("the mod is reloading"))
  h.mod.script("role.list", ...failing)
  await Bun.sleep(LOOKS_MS)
  const [role] = await h.api.context({ [SESSION_ID_FIELD]: sessionId })
  expect(role?.type).toBe("user")
  h.mod.endTurn(agent.id, { text: "late" })
  await within(h.api.wait({ [SESSION_ID_FIELD]: sessionId }), "the late turn")
  h.mod.scripted.clear()
})

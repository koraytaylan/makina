import { afterEach, expect, test } from "bun:test"
import { existsSync } from "node:fs"
import { mkdir, readFile, utimes, writeFile } from "node:fs/promises"
import { join } from "node:path"
import {
  AGENT_BINDINGS_DIRECTORY,
  parseRoleAgentRecord,
  ROLE_COMPACTIONS_DIRECTORY,
  ROLE_RECORD_FILE,
  roleIdOfDescription,
} from "@makina/claude-guard/hooks/guardSupport.ts"
import { errorMessage } from "@makina/core/errorMessage.ts"
import {
  CLAUDE_CONFIG_DIR_KEY,
  INPUT_TOKENS_KEY,
  OUTPUT_TOKENS_KEY,
  PROMPT_ID_KEY,
} from "@makina/core/externalKeys.ts"
import { DIRECTORY_CODE } from "@makina/core/fsBoundedRead.ts"
import { sha256Hex } from "@makina/core/sha256.ts"
import { withEnv } from "@makina/core/test/env.ts"
import { scratchDirectories } from "@makina/core/test/execution.ts"
import { within } from "@makina/core/test/timing.ts"
import { SESSION_ID_FIELD } from "../src/contract.ts"
import { HOOK_NO_VERDICT } from "../src/roleAgentSpec.ts"
import { RULES_FILE } from "../src/roleProcessStateFiles.ts"
import { rulesFileDigest } from "../src/roleRules.ts"
import { SHELL_JOBS_DIRECTORY } from "../src/roleShellJobs.ts"
import { PLAIN_USAGE } from "./claudeFakeMod.ts"
import {
  type AgentHarness,
  agentHarness,
  agentRole,
  promptedAgent,
  spawnedAgent,
} from "./claudeRoleAgentHarness.ts"

const scratch = scratchDirectories("claude-role-agents-")
const harnesses: AgentHarness[] = []
const IDLE_ACTIVITY_PATTERN = /^\d+:idle$/u
const BUSY_ACTIVITY_PATTERN = /^\d+:busy$/u
const FUTURE_MTIME_OFFSET_MS = 10_000

afterEach(() => {
  for (const h of harnesses.splice(0)) {
    h.agents.close()
    h.unbind()
  }
})

async function harness(
  ...options: Parameters<typeof agentHarness> extends [unknown, ...infer Rest] ? Rest : never
) {
  const h = await agentHarness(scratch, ...options)
  harnesses.push(h)
  return h
}

/** The settled role's transcript. */
function contextOf(h: AgentHarness, sessionId: string) {
  return h.api.context({ [SESSION_ID_FIELD]: sessionId })
}

function waitFor(h: AgentHarness, sessionId: string) {
  return within(h.api.wait({ [SESSION_ID_FIELD]: sessionId }), "the role's turn")
}

test("a first prompt writes the role's state, registers its type and spawns it under its role's description", async () => {
  const h = await harness()
  const sessionId = await agentRole(h)
  const agent = await promptedAgent(h, sessionId, "msg_1", "the packet")
  expect(agent.prompts).toEqual(["the packet"])
  expect(roleIdOfDescription(agent.description)).toBe(sessionId)
  const stateDir = join(h.stateRoot, sessionId)
  const record = parseRoleAgentRecord(await readFile(join(stateDir, ROLE_RECORD_FILE), "utf8"))
  expect(record).toEqual({ checkout: h.checkout, model: "sonnet", effort: "high" })
  expect(existsSync(join(stateDir, ROLE_COMPACTIONS_DIRECTORY))).toBe(true)
  const type = h.mod.types.get(agent.type)
  expect(type?.omitClaudeMd).toBe(true)
  expect(type?.tools).toContain("Read")
  expect(JSON.stringify(type?.hooks)).toContain(HOOK_NO_VERDICT)
})

test("a spawned agent is bound to its role with the digest of the rules file on disk", async () => {
  const h = await harness()
  const sessionId = await agentRole(h)
  const agent = await promptedAgent(h, sessionId)
  const binding = JSON.parse(
    await readFile(join(h.stateRoot, AGENT_BINDINGS_DIRECTORY, agent.id), "utf8"),
  )
  const rules = await readFile(join(h.stateRoot, sessionId, RULES_FILE))
  expect(binding).toEqual({ roleId: sessionId, rulesDigest: sha256Hex(rules) })
  expect(binding.rulesDigest).toBe(rulesFileDigest(JSON.parse(rules.toString("utf8"))))
})

test("a prompt file is gone once its request was answered", async () => {
  const h = await harness()
  const sessionId = await agentRole(h)
  await promptedAgent(h, sessionId)
  const [spawn] = h.mod.requestsOf("role.spawn")
  expect(spawn?.promptFile.startsWith(join(h.stateRoot, sessionId))).toBe(true)
  expect(existsSync(spawn?.promptFile ?? "")).toBe(false)
})

test("the user's own instructions reach a role's system prompt, and no project's do", async () => {
  const configDirectory = await scratch()
  await writeFile(join(configDirectory, "CLAUDE.md"), "USER-LAW-1")
  await withEnv({ [CLAUDE_CONFIG_DIR_KEY]: configDirectory }, async () => {
    const h = await harness()
    await writeFile(join(h.checkout, "CLAUDE.md"), "PROJECT-LAW-1")
    const sessionId = await agentRole(h)
    const agent = await promptedAgent(h, sessionId)
    const prompt = h.mod.types.get(agent.type)?.prompt
    expect(prompt).toContain("USER-LAW-1")
    expect(prompt).not.toContain("PROJECT-LAW-1")
  })
})

test("a turn's reply reaches the transcript byte for byte, with its usage on the reply", async () => {
  const h = await harness()
  const sessionId = await agentRole(h)
  const agent = await promptedAgent(h, sessionId)
  const reply = '  {"verdict":"ACCEPT"}\r\n\n'
  h.mod.endTurn(agent.id, { text: reply })
  await waitFor(h, sessionId)
  const messages = await contextOf(h, sessionId)
  expect(messages.map((message) => message.type)).toEqual(["user", "assistant", "idle"])
  expect(messages[1]).toMatchObject({
    type: "assistant",
    text: reply,
    finish: "stop",
    model: PLAIN_USAGE.model,
    tokens: { input: 10, output: 4, reasoning: 0, cacheRead: 3, cacheWrite: 2 },
  })
  expect(messages[2]).toMatchObject({ type: "idle", id: "msg_1", outcome: "succeeded" })
})

test("a later turn is one send to the same agent, delivered through a registered type", async () => {
  const h = await harness()
  const sessionId = await agentRole(h)
  const agent = await promptedAgent(h, sessionId)
  h.mod.endTurn(agent.id, { text: "one" })
  await waitFor(h, sessionId)
  await h.api.prompt({ [SESSION_ID_FIELD]: sessionId, text: "next", id: "msg_2" })
  expect(h.mod.agents).toHaveLength(1)
  expect(agent.prompts).toEqual(["do it", "next"])
  expect(h.mod.requestsOf("role.register")).toHaveLength(2)
  h.mod.endTurn(agent.id, { text: "two" })
  await waitFor(h, sessionId)
  const replies = (await contextOf(h, sessionId)).flatMap((message) => {
    if (message.type === "assistant") {
      return [message.text]
    }
    return []
  })
  expect(replies).toEqual(["one", "two"])
})

test("a repeated admission is a no-op, and a new turn is refused while one runs", async () => {
  const h = await harness()
  const sessionId = await agentRole(h)
  await promptedAgent(h, sessionId)
  const repeated = h.api.prompt({ [SESSION_ID_FIELD]: sessionId, text: "do it", id: "msg_1" })
  await expect(repeated).resolves.toEqual({ id: "msg_1" })
  const refused = h.api.prompt({ [SESSION_ID_FIELD]: sessionId, text: "more", id: "msg_2" })
  await expect(refused).rejects.toThrow("still running a turn")
  expect(h.mod.requestsOf("role.send")).toEqual([])
  expect(h.mod.agents).toHaveLength(1)
})

test("a role with no environment is refused before anything is written", async () => {
  const h = await harness()
  const { id } = await h.api.create({
    title: "bare",
    parentId: undefined,
    directory: h.checkout,
    model: "sonnet#high",
    rules: [],
  })
  await expect(h.api.prompt({ [SESSION_ID_FIELD]: id, text: "go", id: "msg_1" })).rejects.toThrow(
    "has no environment",
  )
  expect(h.mod.requests).toEqual([])
  expect(existsSync(join(h.stateRoot, id))).toBe(false)
})

test("a start check that refuses writes no state and starts no agent", async () => {
  const h = await harness({
    checkStart: () => Promise.reject(new Error("refused: no sandbox for this role")),
  })
  const sessionId = await agentRole(h)
  const failure = await h.api
    .prompt({ [SESSION_ID_FIELD]: sessionId, text: "go", id: "msg_1" })
    .then(
      () => "admitted",
      (error: unknown) => errorMessage(error),
    )
  expect(failure).toBe("refused: no sandbox for this role")
  expect(h.mod.requests.filter(({ kind }) => kind !== "role.host")).toEqual([])
  expect(existsSync(join(h.stateRoot, sessionId))).toBe(false)
})

test("a compaction the guard recorded is on the transcript with its cost, once", async () => {
  const h = await harness()
  const sessionId = await agentRole(h)
  const agent = await promptedAgent(h, sessionId)
  const directory = join(h.stateRoot, sessionId, ROLE_COMPACTIONS_DIRECTORY)
  await mkdir(directory, { recursive: true })
  await writeFile(
    join(directory, "100.json"),
    JSON.stringify({
      trigger: "auto",
      usage: { [INPUT_TOKENS_KEY]: 7, [OUTPUT_TOKENS_KEY]: 2 },
    }),
  )
  h.mod.endTurn(agent.id, { text: "done" })
  await waitFor(h, sessionId)
  await h.api.prompt({ [SESSION_ID_FIELD]: sessionId, text: "next", id: "msg_2" })
  h.mod.endTurn(agent.id, { text: "again" })
  await waitFor(h, sessionId)
  const compactions = (await contextOf(h, sessionId)).filter(({ type }) => type === "compaction")
  expect(compactions).toHaveLength(1)
  expect(compactions[0]).toMatchObject({
    status: "completed",
    tokens: { input: 7, output: 2, cacheRead: 0, cacheWrite: 0 },
  })
})

test("a turn no admission opened is recorded as a foreign admission, and its reply is not taken", async () => {
  const h = await harness()
  const sessionId = await agentRole(h)
  const agent = await promptedAgent(h, sessionId)
  h.mod.endTurn(agent.id, { text: "mine" })
  await waitFor(h, sessionId)
  const owner = { [SESSION_ID_FIELD]: sessionId, [PROMPT_ID_KEY]: "msg_1" }
  expect(h.api.foreignAdmission?.(owner)).toBe(false)
  expect(h.api.ownsCompactedTurn?.(owner)).toBe(true)
  h.mod.endTurn(agent.id, { text: "typed by a person" })
  expect(h.api.foreignAdmission?.(owner)).toBe(true)
  expect(h.api.ownsCompactedTurn?.(owner)).toBe(false)
  const replies = (await contextOf(h, sessionId)).filter(({ type }) => type === "assistant")
  expect(replies).toHaveLength(1)
  expect(replies[0]).toMatchObject({ text: "mine" })
})

test("a role of a task tells the board which agent to open", async () => {
  const h = await harness()
  const sessionId = await agentRole(h, undefined, { plan: "plan-a", task: "task-a" })
  await promptedAgent(h, sessionId)
  await spawnedAgent(h)
  const { boardAgentOf } = await import("../src/runBoard.ts")
  expect(boardAgentOf("plan-a", "task-a")).toBe("agent1")
})

test("api.activity reflects rules mtime touches and running background shell jobs", async () => {
  const h = await harness()
  const workDir = await scratch()
  const sessionId = await agentRole(h, undefined, undefined, join(workDir, "tmp"))
  expect(await h.api.activity?.({ [SESSION_ID_FIELD]: sessionId })).toBeUndefined()
  await promptedAgent(h, sessionId)
  const initial = await h.api.activity?.({ [SESSION_ID_FIELD]: sessionId })
  expect(initial).toMatch(IDLE_ACTIVITY_PATTERN)

  const rulesPath = join(h.stateRoot, sessionId, RULES_FILE)
  const future = new Date(Date.now() + FUTURE_MTIME_OFFSET_MS)
  await utimes(rulesPath, future, future)
  const touched = await h.api.activity?.({ [SESSION_ID_FIELD]: sessionId })
  expect(touched).toMatch(IDLE_ACTIVITY_PATTERN)
  expect(touched).not.toBe(initial)

  const jobDir = join(workDir, SHELL_JOBS_DIRECTORY, "job-1")
  await mkdir(jobDir, { recursive: true })
  await writeFile(join(jobDir, "state"), "running\n")
  expect(await h.api.activity?.({ [SESSION_ID_FIELD]: sessionId })).toMatch(BUSY_ACTIVITY_PATTERN)

  await writeFile(join(jobDir, "state"), "exit 0\n")
  expect(await h.api.activity?.({ [SESSION_ID_FIELD]: sessionId })).toMatch(IDLE_ACTIVITY_PATTERN)
})

test("api.activity honors cancellation before reading a role agent", async () => {
  const h = await harness()
  const sessionId = await agentRole(h)
  await promptedAgent(h, sessionId)
  const reason = new Error("activity probe was cancelled")
  await expect(
    h.api.activity?.({ [SESSION_ID_FIELD]: sessionId }, { signal: AbortSignal.abort(reason) }),
  ).rejects.toBe(reason)
})

test("api.activity rejects an unreadable shell job state instead of reporting the role idle", async () => {
  const h = await harness()
  const workDir = await scratch()
  const sessionId = await agentRole(h, undefined, undefined, join(workDir, "tmp"))
  await promptedAgent(h, sessionId)
  const state = join(workDir, SHELL_JOBS_DIRECTORY, "job-1", "state")
  await mkdir(state, { recursive: true })
  const activity = h.api.activity?.({ [SESSION_ID_FIELD]: sessionId })
  await expect(activity).rejects.toHaveProperty("code", DIRECTORY_CODE)
})

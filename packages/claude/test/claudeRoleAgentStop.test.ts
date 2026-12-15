import { afterEach, expect, test } from "bun:test"
import { existsSync, readFileSync } from "node:fs"
import { mkdir, readdir, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { AGENT_BINDINGS_DIRECTORY, boundRoleId } from "@makina/claude-guard/hooks/guardSupport.ts"
import { errorMessage } from "@makina/core/errorMessage.ts"
import { promptAndExtract } from "@makina/core/promptTurn.ts"
import { SessionInterruptedError } from "@makina/core/sessionInterruptedError.ts"
import { TURN_INTERRUPTED_MESSAGE } from "@makina/core/sessions.ts"
import { scratchDirectories } from "@makina/core/test/execution.ts"
import { pollUntil, within } from "@makina/core/test/timing.ts"
import { SESSION_ID_FIELD } from "../src/contract.ts"
import { ROLE_STOPPED_FILE } from "../src/roleAgentBinding.ts"
import {
  type AgentHarness,
  agentHarness,
  agentRole,
  promptedAgent,
  spawnedAgent,
} from "./claudeRoleAgentHarness.ts"

const scratch = scratchDirectories("claude-role-agent-stop-")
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

/** The stop marker's path of a role. */
/** How long a loaded host may take to reach a role's spawn. */
const SPAWN_BUDGET = { attempts: 500, intervalMs: 10 }
/** A watch interval no test outlasts, so the watch never lists the agents while a test runs. */
const QUIET_PROBE_MS = 600_000

function stoppedMarker(h: AgentHarness, sessionId: string): string {
  return join(h.stateRoot, sessionId, "stopped")
}

test("an interrupt stops the agent, and its aborted turn reads as interrupted with its cost", async () => {
  const h = await harness({ timing: { stopSettleMs: 2000 } })
  const sessionId = await agentRole(h)
  const turn = promptAndExtract(h.api, sessionId, "go", {
    retries: 0,
    backoffMs: 1,
  }).catch((error: unknown) => error)
  const agent = await spawnedAgent(h)
  const interrupt = h.api.interrupt?.({ [SESSION_ID_FIELD]: sessionId, resume: false })
  await pollUntil(() => agent.status === "killed", { attempts: 100, intervalMs: 5 })
  h.mod.endTurn(agent.id, { reason: "aborted" })
  await within(Promise.resolve(interrupt), "the interrupt")
  const failure = await within(turn, "the turn")
  expect(failure).toBeInstanceOf(SessionInterruptedError)
  expect((failure as Error).message).toBe(TURN_INTERRUPTED_MESSAGE)
})

test("a confirmed stop whose turn event never comes settles the turn as interrupted", async () => {
  const h = await harness()
  const sessionId = await agentRole(h)
  await promptedAgent(h, sessionId)
  await h.api.interrupt?.({ [SESSION_ID_FIELD]: sessionId, resume: false })
  await within(h.api.wait({ [SESSION_ID_FIELD]: sessionId }), "the turn")
  const messages = await h.api.context({ [SESSION_ID_FIELD]: sessionId })
  expect(messages.at(-1)).toMatchObject({ type: "idle", outcome: "interrupted" })
})

test("a stop the host does not confirm refuses, naming the agent, and leaves the turn open", async () => {
  const h = await harness()
  const sessionId = await agentRole(h)
  const agent = await promptedAgent(h, sessionId)
  h.mod.script("role.stop", { outcome: "unconfirmed", status: "running" })
  const refused = h.api.interrupt?.({ [SESSION_ID_FIELD]: sessionId, resume: false })
  await expect(Promise.resolve(refused)).rejects.toThrow(
    `role agent ${agent.id} could not be confirmed stopped: it is still running`,
  )
  const messages = await h.api.context({ [SESSION_ID_FIELD]: sessionId })
  expect(messages.map(({ type }) => type)).toEqual(["user"])
})

test("an interrupt of a role with no running turn asks the host nothing", async () => {
  const h = await harness()
  const sessionId = await agentRole(h)
  const agent = await promptedAgent(h, sessionId)
  h.mod.endTurn(agent.id, { text: "done" })
  await within(h.api.wait({ [SESSION_ID_FIELD]: sessionId }), "the turn")
  await h.api.interrupt?.({ [SESSION_ID_FIELD]: sessionId, resume: false })
  expect(h.mod.requestsOf("role.stop")).toEqual([])
})

test("an interrupt during a start cancels it, and a spawn that was still queued stops what it left", async () => {
  const h = await harness({ timing: { admissionWindowMs: 5 } })
  const { promise, resolve } = Promise.withResolvers<void>()
  h.mod.holds.set("role.spawn", promise)
  const sessionId = await agentRole(h)
  await h.api.prompt({ [SESSION_ID_FIELD]: sessionId, text: "go", id: "msg_1" })
  await pollUntil(() => h.mod.requestsOf("role.spawn").length === 1, {
    attempts: 200,
    intervalMs: 5,
  })
  await h.api.interrupt?.({ [SESSION_ID_FIELD]: sessionId, resume: false })
  resolve()
  const wait = h.api.wait({ [SESSION_ID_FIELD]: sessionId })
  await expect(within(wait, "the turn")).rejects.toBeInstanceOf(SessionInterruptedError)
  expect(h.mod.agents[0]?.status).toBe("killed")
})

test("clearing the environment refuses while a turn runs, keeping the role's state, and drops it once the turn ended", async () => {
  const h = await harness()
  const sessionId = await agentRole(h)
  const agent = await promptedAgent(h, sessionId)
  const clear = () => h.api.clearEnvironment?.({ [SESSION_ID_FIELD]: sessionId })
  await expect(Promise.resolve(clear())).rejects.toThrow("still running its turn")
  expect(existsSync(join(h.stateRoot, sessionId, "credential"))).toBe(true)
  expect(existsSync(join(h.stateRoot, AGENT_BINDINGS_DIRECTORY, agent.id))).toBe(true)
  h.mod.endTurn(agent.id, { text: "done" })
  await within(h.api.wait({ [SESSION_ID_FIELD]: sessionId }), "the turn")
  await clear()
  const refused = h.api.prompt({ [SESSION_ID_FIELD]: sessionId, text: "more", id: "msg_2" })
  await expect(refused).rejects.toThrow("has no environment")
})

test("removing a role stops its agent, retires its binding, and removes its credential and state", async () => {
  const h = await harness()
  const sessionId = await agentRole(h)
  const agent = await promptedAgent(h, sessionId)
  const stateDir = join(h.stateRoot, sessionId)
  const credential = await Bun.file(join(stateDir, "credential")).text()
  expect(h.credentials.roleOf(credential)).toBe(sessionId)
  await h.api.remove({ [SESSION_ID_FIELD]: sessionId })
  expect(agent.status).toBe("killed")
  expect(existsSync(stateDir)).toBe(false)
  const bindingPath = join(h.stateRoot, AGENT_BINDINGS_DIRECTORY, agent.id)
  expect(existsSync(bindingPath)).toBe(true)
  const retiredId = boundRoleId(readFileSync(bindingPath, "utf8"))
  expect(retiredId).toBeDefined()
  expect(retiredId).not.toBe(sessionId)
  expect(existsSync(join(h.stateRoot, retiredId ?? "", ROLE_STOPPED_FILE))).toBe(true)
  expect(h.credentials.roleOf(credential)).toBeUndefined()
})

test("a removal whose stop is not confirmed keeps the role, so a retry reaches it", async () => {
  const h = await harness()
  const sessionId = await agentRole(h)
  await promptedAgent(h, sessionId)
  h.mod.script("role.stop", { outcome: "failed", reason: "the host is busy" })
  await expect(h.api.remove({ [SESSION_ID_FIELD]: sessionId })).rejects.toThrow("the host is busy")
  expect(existsSync(join(h.stateRoot, sessionId))).toBe(true)
  await h.api.remove({ [SESSION_ID_FIELD]: sessionId })
  expect(existsSync(join(h.stateRoot, sessionId))).toBe(false)
})

test("unload writes every role's stop marker before it asks the mod anything", async () => {
  // The watch's periodic list cannot fire here, so any request in the measured step is the unload's own.
  const h = await harness({ timing: { probeMs: QUIET_PROBE_MS } })
  const sessionId = await agentRole(h)
  await promptedAgent(h, sessionId)
  const before = h.mod.requests.length
  await h.agents.markStopped()
  expect(existsSync(stoppedMarker(h, sessionId))).toBe(true)
  expect(h.mod.requests).toHaveLength(before)
})

test("an unload that cannot confirm a stop keeps the role's state and marker for the next load", async () => {
  const h = await harness()
  const sessionId = await agentRole(h)
  await promptedAgent(h, sessionId)
  await h.agents.markStopped()
  h.mod.holds.set("role.stop", new Promise(() => undefined))
  await within(h.dispose(), "the unload")
  expect(existsSync(stoppedMarker(h, sessionId))).toBe(true)
})

test("an unload during a start gives up in its grace and keeps the role for the next load", async () => {
  const h = await harness({ timing: { admissionWindowMs: 5 } })
  h.mod.holds.set("role.spawn", new Promise(() => undefined))
  const sessionId = await agentRole(h)
  await h.api.prompt({ [SESSION_ID_FIELD]: sessionId, text: "go", id: "msg_1" })
  await pollUntil(() => h.mod.requestsOf("role.spawn").length > 0, SPAWN_BUDGET)
  await h.agents.markStopped()
  await within(h.dispose(), "the unload")
  expect(existsSync(stoppedMarker(h, sessionId))).toBe(true)
})

test("an agent whose binding cannot be written is stopped, and the role starts afresh on its next admission", async () => {
  const h = await harness()
  const bindings = join(h.stateRoot, AGENT_BINDINGS_DIRECTORY)
  await writeFile(bindings, "not a directory")
  const sessionId = await agentRole(h)
  const prompt = () => h.api.prompt({ [SESSION_ID_FIELD]: sessionId, text: "go", id: "msg_1" })
  await expect(prompt()).rejects.toThrow()
  expect(h.mod.agents[0]?.status).toBe("killed")
  await rm(bindings)
  await prompt()
  expect((await spawnedAgent(h, 2)).status).toBe("running")
})

test("an unload that confirms the stop removes the role's state", async () => {
  const h = await harness()
  const sessionId = await agentRole(h)
  const agent = await promptedAgent(h, sessionId)
  await h.agents.markStopped()
  await within(h.dispose(), "the unload")
  expect(agent.status).toBe("killed")
  expect(existsSync(join(h.stateRoot, sessionId))).toBe(false)
})

test("the sweep stops every agent no live role owns, spares a live role's, and prunes dead bindings", async () => {
  const h = await harness()
  const sessionId = await agentRole(h)
  const live = await promptedAgent(h, sessionId)
  h.mod.agents.push(
    { ...live, id: "orphan1", status: "running", prompts: [] },
    { ...live, id: "ended1", status: "completed", prompts: [] },
  )
  const bindings = join(h.stateRoot, AGENT_BINDINGS_DIRECTORY)
  await mkdir(bindings, { recursive: true })
  const deadRole = "11111111-1111-4111-8111-111111111111"
  await writeFile(join(bindings, "orphan1"), JSON.stringify({ roleId: deadRole, rulesDigest: "x" }))
  expect(await h.agents.sweep(new AbortController().signal)).toBe(true)
  expect(h.mod.requestsOf("role.stop").map(({ agentId }) => agentId)).toEqual(["orphan1"])
  expect(live.status).toBe("running")
  expect(await readdir(bindings)).toEqual([live.id])
})

test("a sweep that cannot confirm a stop answers false", async () => {
  const h = await harness()
  await mkdir(h.stateRoot, { recursive: true })
  const running = {
    id: "orphan1",
    type: "makina:r-1",
    description: "old [x]",
    prompts: [],
    status: "running" as const,
    admissionId: undefined,
  }
  h.mod.agents.push(running)
  h.mod.script("role.stop", { outcome: "unconfirmed", status: "running" })
  expect(await h.agents.sweep(new AbortController().signal)).toBe(false)
})

test("a sweep the mod never answers answers false", async () => {
  const h = await harness({ timing: { requestMs: 20 } })
  h.mod.script("role.list", new Error("the connection to Claude Code is closed"))
  expect(await h.agents.sweep(new AbortController().signal)).toBe(false)
  const failure = await rm(join(h.stateRoot, "absent")).catch((error: unknown) =>
    errorMessage(error),
  )
  expect(failure).toContain("ENOENT")
})

import { afterEach, expect, test } from "bun:test"
import { existsSync } from "node:fs"
import { chmod, readdir } from "node:fs/promises"
import { join } from "node:path"
import { AGENT_BINDINGS_DIRECTORY, boundRoleId } from "@makina/claude-guard/hooks/guardSupport.ts"
import { OWNER_ALL, scratchDirectories, UNDELETABLE_ENTRIES } from "@makina/core/test/execution.ts"
import { within } from "@makina/core/test/timing.ts"
import { SESSION_ID_FIELD } from "../src/contract.ts"
import { boundRoleSeal, ROLE_STOPPED_FILE } from "../src/roleAgentBinding.ts"
import { ROLE_SESSION_ID_PATTERN } from "../src/roleContract.ts"
import {
  type AgentHarness,
  agentHarness,
  agentRole,
  spawnedAgent,
} from "./claudeRoleAgentHarness.ts"

const scratch = scratchDirectories("claude-role-agent-retire-")
const harnesses: AgentHarness[] = []

afterEach(() => {
  for (const h of harnesses.splice(0)) {
    h.agents.close()
    h.unbind()
  }
})

async function harness() {
  const h = await agentHarness(scratch)
  harnesses.push(h)
  return h
}

/** Runs one role through a finished turn and clears its environment, as the host does when a role finishes. */
async function finishedRole(h: AgentHarness, count = 1) {
  const sessionId = await agentRole(h)
  await h.api.prompt({ [SESSION_ID_FIELD]: sessionId, text: "do it", id: `msg_${count}` })
  const agent = await spawnedAgent(h, count)
  const stateDir = join(h.stateRoot, sessionId)
  const credential = await Bun.file(join(stateDir, "credential")).text()
  h.mod.endTurn(agent.id, { text: "done" })
  await within(h.api.wait({ [SESSION_ID_FIELD]: sessionId }), "the turn")
  await h.api.clearEnvironment?.({ [SESSION_ID_FIELD]: sessionId })
  return { sessionId, agent, stateDir, credential }
}

/** The role an agent's binding names. */
async function boundRole(h: AgentHarness, agentId: string): Promise<string | undefined> {
  return boundRoleId(await Bun.file(join(h.stateRoot, AGENT_BINDINGS_DIRECTORY, agentId)).text())
}

test("a finished role's credential and state are removed, and its transcript stays", async () => {
  const h = await harness()
  const { sessionId, stateDir, credential } = await finishedRole(h)
  expect(existsSync(stateDir)).toBe(false)
  expect(h.credentials.roleOf(credential)).toBeUndefined()
  const messages = await h.api.context({ [SESSION_ID_FIELD]: sessionId })
  expect(messages.map((message) => message.type)).toEqual(["user", "assistant", "idle"])
  expect(messages[1]).toMatchObject({ type: "assistant", text: "done" })
})

test("a finished role's agent stays bound, to a stopped role its hook refuses", async () => {
  const h = await harness()
  const { sessionId, agent } = await finishedRole(h)
  const retired = await boundRole(h, agent.id)
  expect(retired).toBeDefined()
  expect(retired).not.toBe(sessionId)
  await expect(boundRoleSeal({ root: h.stateRoot, waitMs: 0 }, agent.id)).rejects.toThrow(
    `refused: role ${retired} was stopped, so its tools are refused`,
  )
})

test("every finished role's agent is bound to the engine's one retired role", async () => {
  const h = await harness()
  const first = await finishedRole(h)
  const second = await finishedRole(h, 2)
  expect(await boundRole(h, second.agent.id)).toBe(await boundRole(h, first.agent.id))
  const roles = (await readdir(h.stateRoot)).filter((name) => ROLE_SESSION_ID_PATTERN.test(name))
  expect(roles).toEqual([(await boundRole(h, first.agent.id)) ?? ""])
})

test("an unload writes no stop marker for a finished role, and removing that role keeps its retired binding", async () => {
  const h = await harness()
  const { sessionId, agent, stateDir } = await finishedRole(h)
  await h.agents.markStopped()
  expect(existsSync(stateDir)).toBe(false)
  const stops = h.mod.requestsOf("role.stop").length
  await h.api.remove({ [SESSION_ID_FIELD]: sessionId })
  expect(h.mod.requestsOf("role.stop")).toHaveLength(stops)
  const bindingPath = join(h.stateRoot, AGENT_BINDINGS_DIRECTORY, agent.id)
  expect(existsSync(bindingPath)).toBe(true)
  const retiredId = await boundRole(h, agent.id)
  expect(retiredId).toBeDefined()
  expect(retiredId).not.toBe(sessionId)
  expect(existsSync(join(h.stateRoot, retiredId ?? "", ROLE_STOPPED_FILE))).toBe(true)
  expect(existsSync(stateDir)).toBe(false)
})

test("a retirement that cannot make the retired role is reported, keeps the role's state and binding, and a retry retires it", async () => {
  const h = await harness()
  const sessionId = await agentRole(h)
  await h.api.prompt({ [SESSION_ID_FIELD]: sessionId, text: "do it", id: "msg_1" })
  const agent = await spawnedAgent(h)
  h.mod.endTurn(agent.id, { text: "done" })
  await within(h.api.wait({ [SESSION_ID_FIELD]: sessionId }), "the turn")
  const clear = () => Promise.resolve(h.api.clearEnvironment?.({ [SESSION_ID_FIELD]: sessionId }))
  await chmod(h.stateRoot, UNDELETABLE_ENTRIES)
  try {
    await expect(clear()).rejects.toThrow("EACCES")
  } finally {
    await chmod(h.stateRoot, OWNER_ALL)
  }
  expect(existsSync(join(h.stateRoot, sessionId, "rules.json"))).toBe(true)
  expect(await boundRole(h, agent.id)).toBe(sessionId)
  await clear()
  expect(existsSync(join(h.stateRoot, sessionId))).toBe(false)
  expect(await boundRole(h, agent.id)).not.toBe(sessionId)
})

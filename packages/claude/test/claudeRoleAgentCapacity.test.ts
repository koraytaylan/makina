import { afterEach, expect, test } from "bun:test"
import { SessionUndeliveredError } from "@makina/core/sessionUndeliveredError.ts"
import { scratchDirectories } from "@makina/core/test/execution.ts"
import { within } from "@makina/core/test/timing.ts"
import { SESSION_ID_FIELD } from "../src/contract.ts"
import {
  type AgentHarness,
  agentHarness,
  agentRole,
  promptedAgent,
  spawnedAgent,
} from "./claudeRoleAgentHarness.ts"

/** The agent a third spawn starts. */
const THIRD_AGENT = 3
/** Long enough for a waiting spawn to look for a slot more than once. */
const SETTLE_MS = 30
/** A slot wait that ends within a test. */
const SHORT_SPAWN_WAIT_MS = 30

const scratch = scratchDirectories("claude-role-agent-capacity-")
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

test("spawns at the host's limit wait in the order they came and start as slots free", async () => {
  const h = await harness({ ceiling: 1, timing: { admissionWindowMs: 5 } })
  const first = await agentRole(h)
  const second = await agentRole(h)
  const third = await agentRole(h)
  const agent = await promptedAgent(h, first)
  await h.api.prompt({ [SESSION_ID_FIELD]: second, text: "second", id: "msg_2" })
  await h.api.prompt({ [SESSION_ID_FIELD]: third, text: "third", id: "msg_3" })
  await Bun.sleep(SETTLE_MS)
  expect(h.mod.agents).toHaveLength(1)
  h.mod.endTurn(agent.id, { text: "done" })
  const next = await spawnedAgent(h, 2)
  expect(next.prompts).toEqual(["second"])
  h.mod.endTurn(next.id, { text: "done" })
  const last = await spawnedAgent(h, THIRD_AGENT)
  expect(last.prompts).toEqual(["third"])
})

test("a role whose start checks finish later keeps its place ahead of a role that came after it", async () => {
  const { promise: secondChecked, resolve: finishSecondChecks } = Promise.withResolvers<void>()
  let checks = 0
  const h = await harness({
    ceiling: 1,
    timing: { admissionWindowMs: 5 },
    // The second role's start checks are the slow ones, so the third finishes first.
    checkStart: () => {
      checks += 1
      return (checks === 2 && secondChecked) || Promise.resolve()
    },
  })
  const first = await agentRole(h)
  const second = await agentRole(h)
  const third = await agentRole(h)
  const agent = await promptedAgent(h, first)
  await h.api.prompt({ [SESSION_ID_FIELD]: second, text: "second", id: "msg_2" })
  await h.api.prompt({ [SESSION_ID_FIELD]: third, text: "third", id: "msg_3" })
  await Bun.sleep(SETTLE_MS)
  h.mod.endTurn(agent.id, { text: "done" })
  await Bun.sleep(SETTLE_MS)
  // The free slot waits for the role that came first rather than going to the third.
  expect(h.mod.agents).toHaveLength(1)
  finishSecondChecks()
  const next = await spawnedAgent(h, 2)
  expect(next.prompts).toEqual(["second"])
  h.mod.endTurn(next.id, { text: "done" })
  const last = await spawnedAgent(h, THIRD_AGENT)
  expect(last.prompts).toEqual(["third"])
})

test("a turn that waits for a slot past the bound fails as undelivered, naming the limit", async () => {
  const h = await harness({
    ceiling: 1,
    timing: { admissionWindowMs: 5, spawnWaitMs: SHORT_SPAWN_WAIT_MS },
  })
  await promptedAgent(h, await agentRole(h))
  const waiting = await agentRole(h)
  await h.api.prompt({ [SESSION_ID_FIELD]: waiting, text: "go", id: "msg_2" })
  const wait = h.api.wait({ [SESSION_ID_FIELD]: waiting })
  const failure = await within(
    wait.catch((error: unknown) => error),
    "the wait",
  )
  expect(failure).toBeInstanceOf(SessionUndeliveredError)
  expect((failure as Error).message).toContain("no slot of the host's 1 agents")
})

test("a spawn the host denies is refused with the host's reason, and starts nothing", async () => {
  const h = await harness()
  const sessionId = await agentRole(h)
  h.mod.script("role.spawn", { outcome: "denied", reason: "no role record" })
  const refused = h.api.prompt({ [SESSION_ID_FIELD]: sessionId, text: "go", id: "msg_1" })
  await expect(refused).rejects.toThrow("no role record")
  expect(h.mod.agents).toEqual([])
})

test("after a failed spawn the role starts again on its next admission", async () => {
  const h = await harness()
  const sessionId = await agentRole(h)
  h.mod.script("role.spawn", { outcome: "failed", reason: "try again" })
  await expect(
    h.api.prompt({ [SESSION_ID_FIELD]: sessionId, text: "go", id: "msg_1" }),
  ).rejects.toThrow("try again")
  await h.api.prompt({ [SESSION_ID_FIELD]: sessionId, text: "go", id: "msg_1" })
  expect((await spawnedAgent(h)).prompts).toEqual(["go"])
})

test("a type the host refuses starts no agent", async () => {
  const h = await harness()
  const sessionId = await agentRole(h)
  h.mod.script("role.register", { outcome: "failed", reason: "bad spec" })
  await expect(
    h.api.prompt({ [SESSION_ID_FIELD]: sessionId, text: "go", id: "msg_1" }),
  ).rejects.toThrow("the host did not take a role's agent type: bad spec")
  expect(h.mod.requestsOf("role.spawn")).toEqual([])
})

test("a send the host refuses leaves the agent's transcript without the turn", async () => {
  const h = await harness()
  const sessionId = await agentRole(h)
  const agent = await promptedAgent(h, sessionId)
  h.mod.endTurn(agent.id, { text: "done" })
  await h.api.wait({ [SESSION_ID_FIELD]: sessionId })
  h.mod.script("role.send", { outcome: "denied", reason: "not offered" })
  await expect(
    h.api.prompt({ [SESSION_ID_FIELD]: sessionId, text: "next", id: "msg_2" }),
  ).rejects.toThrow("the host did not take a role's turn: not offered")
  const messages = await h.api.context({ [SESSION_ID_FIELD]: sessionId })
  expect(messages.filter(({ type }) => type === "user")).toHaveLength(1)
})

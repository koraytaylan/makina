import { beforeEach, expect, test } from "bun:test"
import { MAX_PAYLOAD_BYTES } from "../src/claude/bridgeProtocol.ts"
import { applyRequest } from "../src/claude/modBridge.ts"
import { applyRoleRequest, STOP_CONFIRM_POLLS } from "../src/claude/modRoles.ts"
import type { ModHookContext } from "../src/claude/modTypes.js"
import { MAX_LISTED_ROLE_AGENTS } from "../src/claude/roleWireAnswers.ts"
import { delivered, LIVE_SIGNAL } from "./claudeModDeliveryHarness.ts"
import {
  AGENT,
  CEILING,
  clearRoleMemory,
  completeTurn,
  PROMPT,
  PROMPT_FILE,
  postedEvents,
  ROLE_TYPE,
  roleHarness,
  roleHooks,
  sendRequest,
  spawnRequest,
} from "./claudeModRolesHarness.ts"

const SPEC_FILE = "/state/agent-types/r-1234abcd.json"
const SPEC = {
  name: "r-1234abcd",
  description: "Makina role",
  prompt: "",
  tools: ["Read"],
  disallowedTools: ["Agent"],
  model: "sonnet",
  effort: "low",
  permissionMode: "dontAsk",
  omitClaudeMd: true,
  hooks: {},
}

beforeEach(clearRoleMemory)

/** Whether the model is offered a role type right now. */
function offered($: ModHookContext): Promise<unknown> | undefined {
  return roleHooks().hooks.get("agent.offer")?.($, { agent: ROLE_TYPE }, () =>
    Promise.resolve({ isOffered: true }),
  )
}

test("a role type is registered from its file, under the name the host gives it", async () => {
  const { host, $ } = roleHarness({}, { [SPEC_FILE]: JSON.stringify(SPEC) })
  const request = { kind: "role.register" as const, specFile: SPEC_FILE }
  expect(await applyRoleRequest($, request, LIVE_SIGNAL)).toEqual({
    outcome: "registered",
    agent: `makina:${SPEC.name}`,
  })
  expect(host.registered).toEqual([SPEC as never])
})

test("a file that is no agent type's definition registers nothing", async () => {
  const { host, $ } = roleHarness({}, { [SPEC_FILE]: JSON.stringify({ ...SPEC, memory: "user" }) })
  const request = { kind: "role.register" as const, specFile: SPEC_FILE }
  expect(await applyRoleRequest($, request, LIVE_SIGNAL)).toEqual({
    outcome: "failed",
    reason: `${SPEC_FILE} is not an agent type's definition`,
  })
  expect(host.registered).toEqual([])
})

test("a spawn starts the agent with the prompt the engine wrote, and answers its id and model", async () => {
  const { host, $ } = roleHarness()
  expect(await applyRoleRequest($, spawnRequest(), LIVE_SIGNAL)).toEqual({
    outcome: "spawned",
    agentId: AGENT,
    model: "claude-fake-1",
  })
  expect(
    host.agents.map(({ type, description, prompt }) => ({ type, description, prompt })),
  ).toEqual([{ type: ROLE_TYPE, description: "Developer", prompt: PROMPT }])
})

test("a spawn at the host's limit answers full and starts nothing", async () => {
  const { host, $ } = roleHarness()
  await applyRoleRequest($, spawnRequest(), LIVE_SIGNAL)
  expect(await applyRoleRequest($, spawnRequest(1), LIVE_SIGNAL)).toEqual({ outcome: "full" })
  expect(host.agents.length).toBe(1)
})

test("a host refusal at the limit is a wait, and below it a failure, whatever its text says", async () => {
  const refusal = () => Promise.reject(new Error("refused: 20 spawns are running at once"))
  const below = roleHarness({ spawn: refusal })
  expect(await applyRoleRequest(below.$, spawnRequest(), LIVE_SIGNAL)).toEqual({
    outcome: "failed",
    reason: "refused: 20 spawns are running at once",
  })
  const at = roleHarness({ spawn: refusal })
  at.host.agents.push({
    id: "other",
    type: "general-purpose",
    status: "running",
    description: "",
    prompt: "",
    messages: [],
  })
  // The count taken before the spawn is below this ceiling only when the count after it reaches it.
  let lists = 0
  const counted = {
    ...at.$,
    agent: {
      ...at.$.agent,
      list: () => {
        lists += 1
        if (lists === 1) {
          return Promise.resolve([])
        }
        return at.$.agent.list()
      },
    },
  }
  expect(await applyRoleRequest(counted, spawnRequest(1), LIVE_SIGNAL)).toEqual({ outcome: "full" })
})

test("a hook's refusal of a spawn is answered as denied, with its reason", async () => {
  const deny = "this role agent has no readable role record, so it was not started"
  const { $ } = roleHarness({ spawn: () => Promise.resolve({ deny }) })
  expect(await applyRoleRequest($, spawnRequest(), LIVE_SIGNAL)).toEqual({
    outcome: "denied",
    reason: deny,
  })
})

test("a spawn that started no agent, or lost its prompt, is a failed answer and never a throw", async () => {
  const none = roleHarness({ spawn: () => Promise.resolve({ model: "m" }) })
  expect(await applyRoleRequest(none.$, spawnRequest(), LIVE_SIGNAL)).toEqual({
    outcome: "failed",
    reason: `the host started no agent of type ${ROLE_TYPE}`,
  })
  const lost = roleHarness({}, {})
  expect(await applyRoleRequest(lost.$, spawnRequest(), LIVE_SIGNAL)).toEqual({
    outcome: "failed",
    reason: `no file ${PROMPT_FILE}`,
  })
  expect(lost.host.agents).toEqual([])
})

test("a role request reaches the executor through the loop, answered with its handler", async () => {
  const { $ } = roleHarness()
  expect(await applyRequest($, delivered({ kind: "role.list" }), LIVE_SIGNAL)).toEqual({
    handledBy: "makina-mod",
    outcome: "listed",
    agents: [],
    omitted: 0,
  })
})

test("a role type is hidden from the model, and another type is left to the chain", async () => {
  const { $ } = roleHarness()
  expect(await offered($)).toEqual({ isOffered: false })
  const { hooks } = roleHooks()
  const other = await hooks.get("agent.offer")?.($, { agent: "Explore" }, () =>
    Promise.resolve({ isOffered: true }),
  )
  expect(other).toEqual({ isOffered: true })
})

test("a failed offer hook still hides a role type", async () => {
  const handler = roleHooks().caught.get("agent.offer")
  const next = Object.assign(() => Promise.resolve({ isOffered: true }), { called: false })
  expect(await handler?.(undefined, { agent: ROLE_TYPE }, next)).toEqual({ isOffered: false })
})

test("a send opens the offer around that one send and sets the turn's admission first", async () => {
  const { host, $ } = roleHarness()
  let during: unknown
  const watched = {
    ...$,
    session: {
      ...$.session,
      send: async (input: Parameters<ModHookContext["session"]["send"]>[0]) => {
        during = await offered($)
        return $.session.send(input)
      },
    },
  }
  expect(await applyRoleRequest(watched, sendRequest(), LIVE_SIGNAL)).toEqual({
    outcome: "delivered",
  })
  expect(during).toEqual({ isOffered: true })
  expect(await offered($)).toEqual({ isOffered: false })
  expect(host.sent).toEqual([{ agentId: AGENT, text: PROMPT }])
})

test("a refused send closes the offer and opens no admission", async () => {
  const reason = "no agent by that id"
  const { harness, $ } = roleHarness({
    send: () => Promise.resolve({ isDelivered: false, reason }),
  })
  expect(await applyRoleRequest($, sendRequest(), LIVE_SIGNAL)).toEqual({
    outcome: "denied",
    reason,
  })
  expect(await offered($)).toEqual({ isOffered: false })
  await completeTurn($, AGENT)
  expect(postedEvents(harness)).toEqual([])
})

test("a send that throws is a failed answer, with the offer closed", async () => {
  const { $ } = roleHarness({ send: () => Promise.reject(new Error("the send broke")) })
  expect(await applyRoleRequest($, sendRequest(), LIVE_SIGNAL)).toEqual({
    outcome: "failed",
    reason: "the send broke",
  })
  expect(await offered($)).toEqual({ isOffered: false })
})

test("a stop confirms the agent ended before it answers", async () => {
  const { host, $ } = roleHarness({ stopTo: "killed" })
  await applyRoleRequest($, spawnRequest(), LIVE_SIGNAL)
  const request = { kind: "role.stop" as const, agentId: AGENT }
  expect(await applyRoleRequest($, request, LIVE_SIGNAL)).toEqual({
    outcome: "stopped",
    status: "killed",
  })
  expect(host.stops).toEqual([AGENT])
})

test("an agent already ended or no longer listed counts as stopped, whatever the stop answers", async () => {
  const { host, $ } = roleHarness()
  await applyRoleRequest($, spawnRequest(), LIVE_SIGNAL)
  const [agent] = host.agents
  if (agent !== undefined) {
    agent.status = "completed"
  }
  const failing = { ...$, tool: { call: () => Promise.reject(new Error("nothing to stop")) } }
  const request = { kind: "role.stop" as const, agentId: AGENT }
  expect(await applyRoleRequest(failing, request, LIVE_SIGNAL)).toEqual({
    outcome: "stopped",
    status: "completed",
  })
  const unlisted = { kind: "role.stop" as const, agentId: "gone" }
  expect(await applyRoleRequest($, unlisted, LIVE_SIGNAL)).toEqual({
    outcome: "stopped",
    status: null,
  })
})

test("a stop the host never confirms answers unconfirmed, so no checkout is judged under a live agent", async () => {
  const { host, $ } = roleHarness()
  await applyRoleRequest($, spawnRequest(), LIVE_SIGNAL)
  const request = { kind: "role.stop" as const, agentId: AGENT }
  expect(await applyRoleRequest($, request, LIVE_SIGNAL)).toEqual({
    outcome: "unconfirmed",
    status: "running",
  })
  expect(host.stops.length).toBe(1)
  expect(STOP_CONFIRM_POLLS).toBeGreaterThan(1)
})

test("a list names only role agents, the live ones first, and counts what its bound left out", async () => {
  const { host, $ } = roleHarness()
  const base = { description: "", prompt: "", messages: [] }
  host.agents.push({ ...base, id: "ended", type: ROLE_TYPE, status: "completed" })
  host.agents.push({ ...base, id: "live", type: ROLE_TYPE, status: "running" })
  host.agents.push({ ...base, id: "other", type: "Explore", status: "running" })
  expect(await applyRoleRequest($, { kind: "role.list" }, LIVE_SIGNAL)).toEqual({
    outcome: "listed",
    agents: [
      { id: "live", status: "running" },
      { id: "ended", status: "completed" },
    ],
    omitted: 0,
  })
  for (const index of Array.from({ length: MAX_LISTED_ROLE_AGENTS }, (_, value) => value)) {
    host.agents.push({ ...base, id: `extra${index}`, type: ROLE_TYPE, status: "completed" })
  }
  const answer = await applyRoleRequest($, { kind: "role.list" }, LIVE_SIGNAL)
  expect(answer).toMatchObject({ omitted: CEILING })
  expect(new TextEncoder().encode(JSON.stringify(answer)).byteLength).toBeLessThan(
    MAX_PAYLOAD_BYTES,
  )
})

test("a list the host cannot give is a failed answer", async () => {
  const { $ } = roleHarness({ listsBeforeFailing: 0 })
  expect(await applyRoleRequest($, { kind: "role.list" }, LIVE_SIGNAL)).toEqual({
    outcome: "failed",
    reason: "the agent list is unavailable",
  })
})

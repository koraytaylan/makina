import { beforeEach, expect, test } from "bun:test"
import { BRIDGE_ROLE_EVENT_TOOL } from "../src/claude/bridgeProtocol.ts"
import { applyRoleRequest } from "../src/claude/modRoles.ts"
import {
  MAX_AGENT_TRANSCRIPTS,
  ROLE_EVENT_ATTEMPTS,
  rememberAgentTranscript,
  replyOfMessages,
  roleMemory,
} from "../src/claude/modRoleTurns.ts"
import type { ModMessage } from "../src/claude/modRoleTypes.js"
import type { ModHookContext } from "../src/claude/modTypes.js"
import { MAX_ROLE_REPLY_UNITS, ROLE_REPLY_PART_UNITS } from "../src/claude/roleWireEvents.ts"
import {
  CACHE_CREATION_INPUT_TOKENS_KEY,
  CACHE_READ_INPUT_TOKENS_KEY,
  INPUT_TOKENS_KEY,
  OUTPUT_TOKENS_KEY,
} from "../src/externalKeys.ts"
import { toolResult } from "./claudeMcpHarness.ts"
import { LIVE_SIGNAL } from "./claudeModDeliveryHarness.ts"
import {
  ADMISSION,
  AGENT,
  assistant,
  clearRoleMemory,
  completeTurn,
  postedEvents,
  roleHarness,
  spawnRequest,
  WAIT,
} from "./claudeModRolesHarness.ts"
import { pollUntil } from "./timing.ts"

const INPUT = 1
const OUTPUT = 2
const CACHE_READ = 3
const CACHE_WRITE = 4
const USAGE = {
  [INPUT_TOKENS_KEY]: INPUT,
  [OUTPUT_TOKENS_KEY]: OUTPUT,
  [CACHE_READ_INPUT_TOKENS_KEY]: CACHE_READ,
  [CACHE_CREATION_INPUT_TOKENS_KEY]: CACHE_WRITE,
  model: "claude-fake-1",
}
/** A parts-and-end relay of a two-part reply. */
const TWO_PARTS_AND_END = 3
const QUICK_REPLY = "quick"

beforeEach(clearRoleMemory)

/** A role agent spawned through the executor, with the transcript its turn ended on. */
async function spawnedRole(
  $: ModHookContext,
  host: ReturnType<typeof roleHarness>["host"],
  messages: readonly ModMessage[],
) {
  await applyRoleRequest($, spawnRequest(), LIVE_SIGNAL)
  const [agent] = host.agents
  if (agent === undefined) {
    throw new Error("the fake host started no agent")
  }
  agent.messages = messages
}

test("a turn's reply is its hand-back's report when it made one, and its last message's text otherwise", () => {
  const handback = { tool: "SubagentHandback", input: { message: '{"verdict":"ACCEPT"}' } }
  const refused = { ...handback, input: { message: "refused report" }, isError: true as const }
  expect(replyOfMessages([assistant("first"), assistant("last")])).toBe("last")
  expect(replyOfMessages([assistant("", [handback])])).toBe('{"verdict":"ACCEPT"}')
  expect(replyOfMessages([assistant("own text", [refused])])).toBe("own text")
  const user: ModMessage = { role: "user", text: "tool result", toolUses: [] }
  expect(replyOfMessages([assistant("answer"), user])).toBe("answer")
  expect(replyOfMessages([user])).toBe("")
})

test("a role turn's end goes to the engine in parts, then its end, byte for byte", async () => {
  const { host, harness, $ } = roleHarness()
  const text = `  ${"x".repeat(ROLE_REPLY_PART_UNITS)}\r\n`
  await spawnedRole($, host, [assistant(text)])
  await completeTurn($, AGENT, { usage: USAGE, answer: "made safe, and not what the engine reads" })
  expect(await pollUntil(() => postedEvents(harness).length === TWO_PARTS_AND_END, WAIT)).toBe(true)
  const events = postedEvents(harness)
  const parts = events.filter((event) => event.kind === "part")
  expect(parts.map(({ index, total }) => ({ index, total }))).toEqual([
    { index: 0, total: 2 },
    { index: 1, total: 2 },
  ])
  expect(parts.map((part) => part.text).join("")).toBe(text)
  expect(events.at(-1)).toEqual({
    kind: "end",
    admissionId: ADMISSION,
    agentId: AGENT,
    turnId: "turn-1",
    reason: "answer",
    units: text.length,
    usage: {
      input: INPUT,
      output: OUTPUT,
      cacheRead: CACHE_READ,
      cacheWrite: CACHE_WRITE,
      model: USAGE.model,
    },
    unread: null,
    transcript: null,
  })
})

test("a turn with no usage and no text ends with neither, and the engine judges the empty reply", async () => {
  const { host, harness, $ } = roleHarness()
  await spawnedRole($, host, [assistant("")])
  await completeTurn($, AGENT)
  expect(await pollUntil(() => postedEvents(harness).length === 1, WAIT)).toBe(true)
  expect(postedEvents(harness)[0]).toMatchObject({ kind: "end", units: 0, usage: null })
})

test("a reply past the bound sends no part, so the engine refuses it whole", async () => {
  const { host, harness, $ } = roleHarness()
  await spawnedRole($, host, [assistant("x".repeat(MAX_ROLE_REPLY_UNITS + 1))])
  await completeTurn($, AGENT)
  expect(await pollUntil(() => postedEvents(harness).length === 1, WAIT)).toBe(true)
  expect(postedEvents(harness)[0]).toMatchObject({
    kind: "end",
    units: MAX_ROLE_REPLY_UNITS + 1,
  })
})

test("a transcript the host refuses is reported with its reason, never as an empty reply", async () => {
  const { host, harness, $ } = roleHarness()
  await spawnedRole($, host, [])
  const denied = {
    ...$,
    session: { ...$.session, messages: () => Promise.resolve({ deny: "no such agent" }) },
  }
  await completeTurn(denied, AGENT)
  expect(await pollUntil(() => postedEvents(harness).length === 1, WAIT)).toBe(true)
  expect(postedEvents(harness)[0]).toMatchObject({ units: 0, unread: "no such agent" })
})

test("a transcript that throws is reported with its reason too", async () => {
  const { host, harness, $ } = roleHarness()
  await spawnedRole($, host, [])
  const broken = {
    ...$,
    session: { ...$.session, messages: () => Promise.reject(new Error("read failed")) },
  }
  await completeTurn(broken, AGENT)
  expect(await pollUntil(() => postedEvents(harness).length === 1, WAIT)).toBe(true)
  expect(postedEvents(harness)[0]).toMatchObject({ unread: "read failed" })
})

test("a turn of a role with no open admission is told as foreign, with no reply", async () => {
  const { host, harness, $ } = roleHarness()
  await spawnedRole($, host, [assistant("typed answer")])
  await completeTurn($, AGENT)
  expect(await pollUntil(() => postedEvents(harness).length === 2, WAIT)).toBe(true)
  await completeTurn($, AGENT, { turnId: "turn-2" })
  expect(await pollUntil(() => postedEvents(harness).length === TWO_PARTS_AND_END, WAIT)).toBe(true)
  expect(postedEvents(harness).at(-1)).toMatchObject({
    kind: "end",
    admissionId: null,
    turnId: "turn-2",
    units: 0,
  })
})

test("a turn of any other agent, and of the main loop, reaches the engine not at all", async () => {
  const { host, harness, $ } = roleHarness()
  const base = { description: "", prompt: "", messages: [] }
  host.agents.push({ ...base, id: "explore", type: "Explore", status: "running" })
  await completeTurn($, "explore")
  await completeTurn($, undefined)
  await $.agent.list()
  expect(postedEvents(harness)).toEqual([])
})

test("a turn that ends before its spawn answers keeps its admission", async () => {
  const { host, harness, $ } = roleHarness()
  const spawning = {
    ...$,
    agent: {
      ...$.agent,
      spawn: async (input: Parameters<ModHookContext["agent"]["spawn"]>[0]) => {
        const spawned = await $.agent.spawn(input)
        const [agent] = host.agents
        if (agent !== undefined) {
          agent.messages = [assistant(QUICK_REPLY)]
        }
        await completeTurn($, AGENT)
        return spawned
      },
    },
  }
  await applyRoleRequest(spawning, spawnRequest(), LIVE_SIGNAL)
  expect(await pollUntil(() => postedEvents(harness).length === 2, WAIT)).toBe(true)
  expect(postedEvents(harness).at(-1)).toMatchObject({
    admissionId: ADMISSION,
    units: QUICK_REPLY.length,
  })
})

test("a post the engine fails is retried, and a refused event is not", async () => {
  const { host, harness, $ } = roleHarness()
  await spawnedRole($, host, [assistant("")])
  let failures = 0
  const flaky = {
    ...$,
    mcp: {
      ...$.mcp,
      call: (server: string, tool: string, args: Record<string, unknown>) => {
        if (tool === BRIDGE_ROLE_EVENT_TOOL && failures < 1) {
          failures += 1
          return Promise.reject(new Error("the connection dropped"))
        }
        return $.mcp.call(server, tool, args)
      },
    },
  }
  await completeTurn(flaky, AGENT)
  expect(await pollUntil(() => postedEvents(harness).length === 1, WAIT)).toBe(true)
  expect(failures).toBe(1)
})

test("an event the engine refuses as invalid is posted once", async () => {
  const { host, $ } = roleHarness()
  await spawnedRole($, host, [assistant("")])
  let posts = 0
  const refusing = {
    ...$,
    mcp: {
      ...$.mcp,
      call: (_server: string, tool: string) => {
        if (tool === BRIDGE_ROLE_EVENT_TOOL) {
          posts += 1
        }
        return Promise.resolve(
          toolResult({ ok: false, reason: "invalid-arguments", message: "refused: gap" }),
        )
      },
    },
  }
  await completeTurn(refusing, AGENT)
  expect(await pollUntil(() => posts === 1, WAIT)).toBe(true)
  await $.agent.list()
  expect(posts).toBe(1)
})

test("a turn end the engine never takes is given up after its attempts, on the debug log", async () => {
  const { host, harness, $ } = roleHarness()
  await spawnedRole($, host, [assistant("")])
  let posts = 0
  const down = {
    ...$,
    mcp: {
      ...$.mcp,
      call: (_server: string, tool: string) => {
        if (tool === BRIDGE_ROLE_EVENT_TOOL) {
          posts += 1
        }
        return Promise.resolve(
          toolResult({ ok: false, reason: "closed", message: "the connection is closed" }),
        )
      },
    },
  }
  await completeTurn(down, AGENT)
  expect(await pollUntil(() => harness.debugLogs.length === 1, WAIT)).toBe(true)
  expect(posts).toBe(ROLE_EVENT_ATTEMPTS)
  expect(harness.debugLogs[0]).toContain(`the turn of role agent ${AGENT} did not reach the engine`)
})

test("a failed role turn names its agent's transcript, and an answered one does not", async () => {
  rememberAgentTranscript(AGENT, "/home/u/.claude/projects/p/session.jsonl")
  const { $, harness } = roleHarness()
  const memory = roleMemory()
  memory.admissions.set(AGENT, ADMISSION)
  await completeTurn($, AGENT, { reason: "error" })
  expect(await pollUntil(() => postedEvents(harness).length > 0, WAIT)).toBe(true)
  expect(postedEvents(harness).at(-1)).toMatchObject({
    kind: "end",
    reason: "error",
    transcript: `/home/u/.claude/projects/p/session/subagents/agent-${AGENT}.jsonl`,
  })
})

test("a session transcript of another shape names no agent transcript, and the memory stays bounded", () => {
  rememberAgentTranscript("agent-other", "/home/u/session.log")
  expect(roleMemory().transcripts.size).toBe(0)
  for (let index = 0; index <= MAX_AGENT_TRANSCRIPTS; index += 1) {
    rememberAgentTranscript(`agent-${index}`, "/home/u/session.jsonl")
  }
  expect(roleMemory().transcripts.size).toBe(MAX_AGENT_TRANSCRIPTS)
  expect(roleMemory().transcripts.has("agent-0")).toBe(false)
})

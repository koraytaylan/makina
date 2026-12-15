import { expect, test } from "bun:test"
import {
  isModBridgeTool,
  MOD_PLUGIN_NAME,
  ROLE_COMPACTIONS_DIRECTORY,
} from "@makina/claude-guard/hooks/guardSupport.ts"
import { BRIDGE_CALL_NAMES, BRIDGE_HELLO_TOOL } from "../src/bridgeProtocol.ts"
import { pluginMcpToolName } from "../src/modSupport.ts"
import {
  AGENT_ID,
  boundState,
  CLOCK_NOW,
  guardContext,
  guardHooks,
  RECORD,
  ROLE_ID,
  ROOT,
  recordingNext,
  STRANGER_ID,
} from "./claudeGuardHarness.ts"

const HANDBACK = `<agent-message from="${AGENT_ID}">\n[Subagent hand-back] The text below`
const NOTIFICATION = `<task-notification>\n<task-id>${AGENT_ID}</task-id>\n<status>completed</status>`
const DROPPED = { drop: "a Makina role reports to the engine, not to the conversation" }
const TOKENS_BEFORE = 70
const TOKENS_AFTER = 10

/** The events one step's hook passed on, consumed as the host consumes a stream, and its chunks. */
async function stepEvents(files: Readonly<Record<string, string>>, e: unknown) {
  const seen: unknown[] = []
  const next = async function* (event: unknown) {
    seen.push(event)
    yield await Promise.resolve("chunk")
    return "done"
  }
  const hook = guardHooks().hooks.get("turn.step") as (
    ...args: unknown[]
  ) => AsyncGenerator<unknown, unknown, undefined>
  const chunks: unknown[] = []
  for await (const chunk of hook(guardContext(files).$, e, next)) {
    chunks.push(chunk)
  }
  return { seen, chunks }
}

/** Runs the prompt.submit hook and says what became of the prompt. */
async function submitted(origin: string, text: string) {
  const { seen, next } = recordingNext({ text })
  const answer = await guardHooks().hooks.get("prompt.submit")?.(
    guardContext(boundState()).$,
    { text, origin: { kind: origin } },
    next,
  )
  return { answer, entered: seen.length > 0 }
}

/** Runs the session.compact hook over a bound state and returns its answer and what it wrote. */
async function compacted(e: unknown, result: unknown) {
  const { $, written } = guardContext(boundState())
  const answer = await guardHooks().hooks.get("session.compact")?.($, e, recordingNext(result).next)
  return { answer, written }
}

/** Runs the tool.check hook for a call raised by `plugin`. */
async function checked(tool: string, plugin?: string) {
  const { seen, next } = recordingNext({ decision: "ask" })
  const answer = await guardHooks().hooks.get("tool.check")?.(
    guardContext().$,
    { tool },
    Object.assign(next, { origin: { plugin } }),
  )
  return { answer, beneath: seen.length > 0 }
}

test("a bound agent's every request names its pinned model and effort, a fallback's included", async () => {
  const e = { agentId: AGENT_ID, model: "claude-fallback-1", effort: "low" }
  expect(await stepEvents(boundState(), e)).toEqual({
    seen: [{ ...e, model: RECORD.model, effort: RECORD.effort }],
    chunks: ["chunk"],
  })
})

test("a step of the main loop or of another agent keeps its own model", async () => {
  const main = { model: "claude-main-1", effort: "high" }
  const stranger = { ...main, agentId: STRANGER_ID }
  expect((await stepEvents(boundState(), main)).seen).toEqual([main])
  expect((await stepEvents(boundState(), stranger)).seen).toEqual([stranger])
})

test("a bound agent's hand-back is dropped, so the main model never wakes", async () => {
  expect(await submitted("peer", HANDBACK)).toEqual({ answer: DROPPED, entered: false })
})

test("a bound agent's task notification is dropped too", async () => {
  expect(await submitted("task-notification", NOTIFICATION)).toEqual({
    answer: DROPPED,
    entered: false,
  })
})

test("a person's prompt is never dropped, whatever it says", async () => {
  expect((await submitted("composer", HANDBACK)).entered).toBe(true)
  expect((await submitted("composer", NOTIFICATION)).entered).toBe(true)
})

test("a notification names its agent only in the envelope at its start", async () => {
  expect((await submitted("peer", `Quoting: ${HANDBACK}`)).entered).toBe(true)
  expect((await submitted("task-notification", `\n${NOTIFICATION}`)).entered).toBe(true)
})

test("another agent's hand-back still reaches the main model", async () => {
  const text = HANDBACK.replace(AGENT_ID, STRANGER_ID)
  expect((await submitted("peer", text)).entered).toBe(true)
})

test("a role agent's compaction is recorded by its counts, and never its transcript", async () => {
  const usage = { total: 1 }
  const counts = { tokensBefore: TOKENS_BEFORE, tokensAfter: TOKENS_AFTER, usage }
  const result = { messages: [{ text: "secret" }], ...counts }
  const { answer, written } = await compacted({ agentId: AGENT_ID, trigger: "auto" }, result)
  expect(answer).toBe(result)
  const path = `${ROOT}/${ROLE_ID}/${ROLE_COMPACTIONS_DIRECTORY}/${CLOCK_NOW}.json`
  expect([...written.keys()]).toEqual([path])
  expect(JSON.parse(written.get(path) ?? "")).toEqual({ trigger: "auto", ...counts })
})

test("a skipped compaction, the main conversation's and another agent's leave no record", async () => {
  const counts = { messages: [], tokensBefore: 1, tokensAfter: 1 }
  const outcomes = await Promise.all([
    compacted({ agentId: AGENT_ID, trigger: "auto" }, { skip: "off" }),
    compacted({ trigger: "manual" }, counts),
    compacted({ agentId: STRANGER_ID, trigger: "auto" }, counts),
  ])
  expect(outcomes.map(({ written }) => written.size)).toEqual([0, 0, 0])
})

test("the mod's bridge tool and a tool named as any bridge call read as bridge tools, and no other tool does: the guard's own spelling of their prefix is the engine's", () => {
  const names = [BRIDGE_HELLO_TOOL, ...BRIDGE_CALL_NAMES].map((name) =>
    pluginMcpToolName(MOD_PLUGIN_NAME, name),
  )
  expect(names.filter((name) => !isModBridgeTool(name))).toEqual([])
  const others = [
    pluginMcpToolName(MOD_PLUGIN_NAME, "verify"),
    pluginMcpToolName(MOD_PLUGIN_NAME, "hostile"),
    pluginMcpToolName("another", BRIDGE_HELLO_TOOL),
    BRIDGE_HELLO_TOOL,
  ]
  expect(others.filter(isModBridgeTool)).toEqual([])
})

test("the mod's own bridge call needs no person's answer, and nothing else is cleared", async () => {
  const bridge = pluginMcpToolName(MOD_PLUGIN_NAME, BRIDGE_HELLO_TOOL)
  expect(await checked(bridge, MOD_PLUGIN_NAME)).toEqual({
    answer: { decision: "allow" },
    beneath: false,
  })
  const asked = { answer: { decision: "ask" }, beneath: true }
  expect(await checked(bridge, "engine")).toEqual(asked)
  expect(await checked(bridge)).toEqual(asked)
  expect(await checked("Bash", MOD_PLUGIN_NAME)).toEqual(asked)
})

async function runTurnStepWithCounting(
  hooks: ReturnType<typeof guardHooks>,
  ctx: unknown,
  event: unknown,
): Promise<unknown[]> {
  const stepHook = hooks.hooks.get("turn.step") as (
    hookCtx: unknown,
    hookEvent: unknown,
    next: (e: unknown) => AsyncGenerator<unknown, unknown, undefined>,
  ) => AsyncGenerator<unknown, unknown, undefined>
  const seen: unknown[] = []
  for await (const _chunk of stepHook(ctx, event, async function* (e: unknown) {
    seen.push(e)
    yield await Promise.resolve("ok")
    return "done"
  })) {
    // consume stream
  }
  return seen
}

test("remembered role agents drop late hand-backs even after bindings are removed, and use cached pins without re-reading disk", async () => {
  const hooks = guardHooks()
  const { $ } = guardContext(boundState())
  let readCalls = 0
  const countingContext = {
    ...$,
    fs: {
      ...$.fs,
      read: (path: string) => {
        readCalls += 1
        return $.fs.read(path)
      },
    },
  }
  const spawnedId = `late-${AGENT_ID}`
  const spawn = hooks.hooks.get("agent.spawn") as (
    ctx: unknown,
    event: unknown,
    next: (e: unknown) => Promise<unknown>,
  ) => Promise<unknown>
  await spawn(
    countingContext,
    { subagentType: "makina:architect", description: `Architect [${ROLE_ID}]`, cwd: "/tmp" },
    () => Promise.resolve({ agentId: spawnedId }),
  )
  const readsAfterSpawn = readCalls

  const seen = await runTurnStepWithCounting(hooks, countingContext, {
    agentId: spawnedId,
    model: "fallback",
    effort: "low",
  })
  expect(seen).toEqual([{ agentId: spawnedId, model: RECORD.model, effort: RECORD.effort }])
  expect(readCalls).toBe(readsAfterSpawn)

  const submit = hooks.hooks.get("prompt.submit") as (
    ctx: unknown,
    event: unknown,
    next: (e: unknown) => Promise<unknown>,
  ) => Promise<unknown>
  const { next, seen: passed } = recordingNext({ text: "late" })
  const dropResult = await submit(
    guardContext({}).$,
    { text: `<agent-message from="${spawnedId}">\n[Subagent hand-back]`, origin: { kind: "peer" } },
    next,
  )
  expect(dropResult).toEqual(DROPPED)
  expect(passed).toEqual([])
})

test("a known role agent fails closed on turn.step if its model pin cannot be read and is not cached", async () => {
  const hooks = guardHooks()
  const unknownPinId = `unpinned-${AGENT_ID}`
  const spawn = hooks.hooks.get("agent.spawn") as (
    ctx: unknown,
    event: unknown,
    next: (e: unknown) => Promise<unknown>,
  ) => Promise<unknown>
  await spawn(
    guardContext(boundState()).$,
    {
      subagentType: "makina:architect",
      description: "resumed",
      resume: { agentId: AGENT_ID },
      cwd: "/tmp",
    },
    () => Promise.resolve({ agentId: unknownPinId }),
  )

  await expect(
    runTurnStepWithCounting(hooks, guardContext({}).$, {
      agentId: unknownPinId,
      model: "fallback",
      effort: "low",
    }),
  ).rejects.toThrow("this role agent's model pin could not be verified")
})

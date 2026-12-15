import { expect, test } from "bun:test"
import { readFile } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"
import {
  AGENT_BINDINGS_DIRECTORY,
  guardStateRoot,
  isRoleAgentType,
  MOD_PLUGIN_NAME,
  ROLE_AGENT_TYPE_PREFIX,
  ROLE_ID_PATTERN,
  ROLE_RECORD_FILE,
  roleIdOfDescription,
  roleSpawnDescription,
} from "@makina/claude-guard/hooks/guardSupport.ts"
import { XDG_STATE_HOME_KEY } from "@makina/core/externalKeys.ts"
import { withEnv, withStateHome } from "@makina/core/test/env.ts"
import { roleStateRoot } from "../src/roleAgentBinding.ts"
import { ROLE_SESSION_ID_PATTERN } from "../src/roleContract.ts"
import {
  AGENT_ID,
  boundState,
  guardContext,
  guardHooks,
  RECORD,
  ROLE_ID,
  ROOT,
  recordingNext,
  STRANGER_ID,
} from "./claudeGuardHarness.ts"

const ROLE_TYPE = `${ROLE_AGENT_TYPE_PREFIX}r-1234abcd`
const REFUSAL = "this role agent has no readable role record, so it was not started"

/** A role spawn's input with the given fields over a valid one. */
function spawnInput(fields: Record<string, unknown> = {}) {
  return {
    subagentType: ROLE_TYPE,
    description: roleSpawnDescription("Developer of task one", ROLE_ID),
    ...fields,
  }
}

/** Runs the agent.spawn hook. */
function spawn(files: Readonly<Record<string, string>>, e: unknown, next: unknown) {
  return guardHooks().hooks.get("agent.spawn")?.(guardContext(files).$, e, next)
}

test("the guard's spellings agree with the engine's, which it cannot import", async () => {
  const stateRoots = await withStateHome("makina-guard-", (stateHome) =>
    Promise.resolve([guardStateRoot(stateHome, "/ignored/home"), roleStateRoot()]),
  )
  expect(stateRoots[0]).toBe(stateRoots[1])
  expect(guardStateRoot("", "/home/you")).toBe(
    join("/home/you", ".local", "state", "makina", "claude-roles"),
  )
  expect(guardStateRoot(undefined, undefined)).toBeUndefined()
  expect(ROLE_ID_PATTERN.source).toBe(ROLE_SESSION_ID_PATTERN.source)
  const manifest = JSON.parse(await readFile(".claude-plugin/plugin.json", "utf8"))
  expect(manifest.name).toBe(MOD_PLUGIN_NAME)
  expect(isRoleAgentType(`${manifest.name}:r-1`)).toBe(true)
})

test("a relative XDG_STATE_HOME is ignored for the home's default, as the engine's own lookup ignores it", async () => {
  const relative = "relative/state"
  const home = homedir()
  const stateRoots = await withEnv({ [XDG_STATE_HOME_KEY]: relative }, () =>
    Promise.resolve([guardStateRoot(relative, home), roleStateRoot()]),
  )
  expect(stateRoots[0]).toBe(join(home, ".local", "state", "makina", "claude-roles"))
  expect(stateRoots[0]).toBe(stateRoots[1])
  expect(guardStateRoot(relative, undefined)).toBeUndefined()
})

test("a description names its role only by the bracket at its very end", () => {
  expect(roleIdOfDescription(`Reviewer [x] [${ROLE_ID}]`)).toBe(ROLE_ID)
  expect(roleIdOfDescription(`Reviewer [${ROLE_ID}] of a task`)).toBeUndefined()
  expect(roleIdOfDescription("Reviewer [not-a-role]")).toBeUndefined()
})

test("a role agent is placed in the checkout its role records, and nothing else about it changes", async () => {
  const { seen, next } = recordingNext()
  const e = spawnInput()
  await spawn(boundState(), e, next)
  expect(seen).toEqual([{ ...e, cwd: RECORD.checkout }])
})

test("a spawn of any other type passes untouched, even in a state with roles", async () => {
  const { seen, next } = recordingNext()
  const e = spawnInput({ subagentType: "general-purpose", description: "Explore the code" })
  await spawn({}, e, next)
  expect(seen).toEqual([e])
})

test("a role spawn with no bound role, no record or a malformed one is refused and starts nothing", async () => {
  const { seen, next } = recordingNext()
  const recordFile = `${ROOT}/${ROLE_ID}/${ROLE_RECORD_FILE}`
  const refusals = await Promise.all([
    spawn(boundState(), spawnInput({ description: "Developer" }), next),
    spawn({}, spawnInput(), next),
    spawn(boundState({ ...RECORD, extra: 1 }), spawnInput(), next),
    spawn(boundState({ ...RECORD, checkout: "relative" }), spawnInput(), next),
    spawn({ [recordFile]: "not json" }, spawnInput(), next),
  ])
  expect(new Set(refusals.map((refusal) => JSON.stringify(refusal)))).toEqual(
    new Set([JSON.stringify({ deny: REFUSAL })]),
  )
  expect(seen).toEqual([])
})

test("a guard that fails is a refusal, not a spawn in the session's directory", () => {
  const handler = guardHooks().caught.get("agent.spawn")
  const { seen, next } = recordingNext()
  const caught = Object.assign(next, { called: false })
  expect(handler?.(guardContext().$, spawnInput(), caught)).toEqual({ deny: REFUSAL })
  expect(seen).toEqual([])
})

test("a guard that fails after its spawn started keeps that spawn's own answer", async () => {
  const handler = guardHooks().caught.get("agent.spawn")
  const answer = { model: "claude-fake-1", agentId: AGENT_ID }
  const caught = Object.assign(recordingNext(answer).next, { called: true })
  expect(await handler?.(guardContext().$, spawnInput(), caught)).toEqual(answer)
})

test("a resumed agent must be bound, and keeps the directory it has", async () => {
  const bound = recordingNext()
  const e = spawnInput({ resume: { agentId: AGENT_ID }, description: "resumed" })
  await spawn(boundState(), e, bound.next)
  expect(bound.seen).toEqual([e])
  const stranger = recordingNext()
  const resumed = spawnInput({ resume: { agentId: STRANGER_ID } })
  expect(await spawn(boundState(), resumed, stranger.next)).toEqual({ deny: REFUSAL })
  expect(stranger.seen).toEqual([])
})

test("agent.spawn caches spawned agent pin across guard reloads before the binding file lands on disk", async () => {
  const raceAgentId = "race-agent-pin-1"
  const filesWithoutBinding = {
    [`${ROOT}/${ROLE_ID}/${ROLE_RECORD_FILE}`]: JSON.stringify(RECORD),
    [`${ROOT}/${AGENT_BINDINGS_DIRECTORY}/other`]: JSON.stringify({
      roleId: ROLE_ID,
      rulesDigest: "d",
    }),
  }
  const { next } = recordingNext({ model: "claude-fake-1", agentId: raceAgentId })
  await guardHooks().hooks.get("agent.spawn")?.(
    guardContext(filesWithoutBinding).$,
    spawnInput(),
    next,
  )
  const reloaded = guardHooks().hooks
  const stepped: unknown[] = []
  const stream = reloaded.get("turn.step")?.(
    guardContext(filesWithoutBinding).$,
    { agentId: raceAgentId, model: "claude-fallback", effort: "low" },
    async function* (event: unknown) {
      stepped.push(event)
      yield await Promise.resolve("chunk")
      return "done"
    },
  ) as AsyncGenerator<unknown, unknown, undefined>
  await stream.next()
  expect(stepped).toEqual([{ agentId: raceAgentId, model: RECORD.model, effort: RECORD.effort }])
  const dropped = await reloaded.get("prompt.submit")?.(
    guardContext(filesWithoutBinding).$,
    { text: `<agent-message from="${raceAgentId}">\nhi`, origin: { kind: "peer" } },
    recordingNext().next,
  )
  expect(dropped).toEqual({ drop: "a Makina role reports to the engine, not to the conversation" })
})

import { expect, test } from "bun:test"
import { existsSync } from "node:fs"
import { mkdir, realpath, writeFile } from "node:fs/promises"
import { join } from "node:path"
import {
  readAutoResumeMarker,
  UNLOAD_REASON,
  writeAutoResumeMarker,
} from "@makina/core/backgroundRun.ts"
import { loadCheckpoint, saveCheckpoint, stopRequestPath } from "@makina/core/checkpoint.ts"
import { stopRequested } from "@makina/core/checkpointStop.ts"
import type { TaskCheckpoint } from "@makina/core/checkpointTypes.ts"
import { ORCHESTRATOR_SESSION_ID_KEY } from "@makina/core/externalKeys.ts"
import { TMP_VARIABLE, withStateHome } from "@makina/core/test/env.ts"
import { initTestRepository, scratchDirectories } from "@makina/core/test/execution.ts"
import { pollUntil, within } from "@makina/core/test/timing.ts"
import type { BridgeProducer } from "../src/bridgeQueue.ts"
import { SESSION_ID_FIELD } from "../src/contract.ts"
import { createClaudeHost } from "../src/host.ts"
import { type ClaudeServerDeps, startClaudeServer } from "../src/lifecycle.ts"
import { FakeMod } from "./claudeFakeMod.ts"
import {
  engineConfig,
  fakeQueue,
  serveUntilAborted,
  WAIT_LABEL,
} from "./claudeLifecycleFixtures.ts"
import { locatingRecordingHost } from "./claudeLocatingHost.ts"
import { framedInput, SESSION_ID } from "./claudeMcpHarness.ts"
import { POLL, savedRun } from "./claudeRoleLifecycleFixtures.ts"

/** The coordinator a run of the old system recorded, a `claude -p` session. */
const COORDINATOR_SESSION = "cf190192-0000-4000-8000-000000000000"
/** Long enough for an adoption that wrongly went ahead to have shown. */
const SETTLE_MS = 30

const scratch = scratchDirectories("claude-lifecycle-agents-")

/** A queue whose role requests go to `mod`; `calls` records the rest. */
function modQueue(mod: FakeMod): BridgeProducer {
  return { ...fakeQueue().queue, request: mod.request }
}

/** The deps of an engine that runs roles as agents, over a scratch state root. */
async function agentDeps(createHost: ClaudeServerDeps["createHost"]): Promise<ClaudeServerDeps> {
  return {
    createHost,
    serve: serveUntilAborted(),
    mainModelWaitMs: 0,
    roleStateRoot: await realpath(await scratch()),
    agentRoles: { checkStart: () => Promise.resolve(), timing: { stopSettleMs: 1 } },
  }
}

test("an engine of role agents writes each role's stop marker before anything else of its unload", async () => {
  await withStateHome("claude-lifecycle-agents-state-", async () => {
    const root = await realpath(await scratch())
    await initTestRepository(root)
    const mod = new FakeMod()
    const seen: boolean[] = []
    let marker = ""
    const createHost: ClaudeServerDeps["createHost"] = (config) => {
      const parts = createClaudeHost(config)
      const { sessions } = parts.host
      const dispose = () => {
        seen.push(existsSync(marker))
        return sessions.dispose()
      }
      return { ...parts, host: { ...parts.host, sessions: { ...sessions, dispose } } }
    }
    const deps = await agentDeps(createHost)
    let created: ReturnType<typeof createClaudeHost> | undefined
    const capturing: ClaudeServerDeps["createHost"] = (config) => {
      created = createHost(config)
      return created
    }
    const queue = modQueue(mod)
    const lifecycle = await within(
      startClaudeServer(engineConfig(root, SESSION_ID), queue, { ...deps, createHost: capturing }),
      WAIT_LABEL,
    )
    const controller = new AbortController()
    const running = lifecycle.run(framedInput([]), () => undefined, controller.signal)
    const api = created?.host.sessions.api
    if (api === undefined) {
      throw new Error("the host was not created")
    }
    const { id } = await api.create({
      title: "role",
      parentId: undefined,
      directory: root,
      model: "sonnet#high",
      rules: [{ action: "read", resource: "*", effect: "allow" }],
    })
    await api.environment?.({
      [SESSION_ID_FIELD]: id,
      variables: { [TMP_VARIABLE]: "/x" },
      checkout: root,
    })
    await api.prompt({ [SESSION_ID_FIELD]: id, text: "go", id: "msg_1" })
    marker = join(deps.roleStateRoot ?? "", id, "stopped")
    controller.abort()
    await within(running, WAIT_LABEL)
    expect(seen).toEqual([true])
    expect(mod.agents[0]?.status).toBe("killed")
  })
})

test("a load adopts a marked run only after its sweep confirmed every stray agent stopped", async () => {
  const root = await realpath(await scratch())
  const slug = "0001-swept"
  await savedRun(root, slug, "stopped", SESSION_ID)
  await writeAutoResumeMarker(root, slug, { at: Date.now(), attempts: 1, reason: UNLOAD_REASON })
  const calls: string[] = []
  const mod = new FakeMod()
  mod.agents.push({
    id: "orphan1",
    type: "makina:r-1",
    description: "role",
    prompts: [],
    status: "running",
    admissionId: undefined,
  })
  await withStateHome("claude-lifecycle-agents-swept-", async () => {
    const deps = await agentDeps(locatingRecordingHost(calls, SESSION_ID, root))
    const lifecycle = await within(
      startClaudeServer(engineConfig(root, SESSION_ID), modQueue(mod), deps),
      WAIT_LABEL,
    )
    const controller = new AbortController()
    const running = lifecycle.run(framedInput([]), () => undefined, controller.signal)
    await pollUntil(() => readAutoResumeMarker(root, slug) === undefined, POLL)
    controller.abort()
    await within(running, WAIT_LABEL)
  })
  expect(mod.agents[0]?.status).toBe("killed")
  expect(calls.length).toBeGreaterThan(0)
})

test("a stray agent that cannot be confirmed stopped keeps every resume marker", async () => {
  const root = await realpath(await scratch())
  const slug = "0001-held"
  await savedRun(root, slug, "stopped", SESSION_ID)
  await writeAutoResumeMarker(root, slug, { at: Date.now(), attempts: 1, reason: UNLOAD_REASON })
  const calls: string[] = []
  const mod = new FakeMod()
  mod.agents.push({
    id: "orphan1",
    type: "makina:r-1",
    description: "role",
    prompts: [],
    status: "running",
    admissionId: undefined,
  })
  mod.script("role.stop", { outcome: "unconfirmed", status: "running" })
  await withStateHome("claude-lifecycle-agents-held-", async () => {
    const deps = await agentDeps(locatingRecordingHost(calls, SESSION_ID, root))
    const lifecycle = await within(
      startClaudeServer(engineConfig(root, SESSION_ID), modQueue(mod), deps),
      WAIT_LABEL,
    )
    const controller = new AbortController()
    const running = lifecycle.run(framedInput([]), () => undefined, controller.signal)
    await pollUntil(() => mod.requestsOf("role.stop").length > 0, POLL)
    await Bun.sleep(SETTLE_MS)
    controller.abort()
    await within(running, WAIT_LABEL)
  })
  expect(readAutoResumeMarker(root, slug)).toBeDefined()
  // The only synthetic host call on load is the notice that the interrupted-run scan shows.
  expect(calls.filter((call) => call !== "synthetic")).toEqual([])
})

test("a run stopped under the old system, with a process coordinator, a failed task and a stop marker, is not adopted", async () => {
  const root = await realpath(await scratch())
  const slug = "0012-old-system"
  await savedRun(root, slug, "failed", SESSION_ID)
  const saved = await within(loadCheckpoint(root, slug), WAIT_LABEL)
  if (saved === undefined) {
    throw new Error("the saved run was not written")
  }
  const failedTask: TaskCheckpoint = {
    stage: "failed",
    transientRetries: 0,
    gateAttempts: 0,
    reviewAttempts: 0,
    mergeAttempts: 0,
    worktree: join(root, "wt"),
    branch: "makina/0012-old-system/prove-the-stall",
    [ORCHESTRATOR_SESSION_ID_KEY]: COORDINATOR_SESSION,
    failureReason: "orchestrator ended before its task reached a verified terminal state",
  }
  await saveCheckpoint(root, { ...saved, tasks: { "prove-the-stall": failedTask } })
  await writeFile(
    stopRequestPath(root, slug),
    `${JSON.stringify({ source: "dashboard", requestedAt: Date.now() })}\n`,
  )
  const calls: string[] = []
  const mod = new FakeMod()
  await withStateHome("claude-lifecycle-agents-old-", async () => {
    const deps = await agentDeps(locatingRecordingHost(calls, SESSION_ID, root))
    const lifecycle = await within(
      startClaudeServer(engineConfig(root, SESSION_ID), modQueue(mod), deps),
      WAIT_LABEL,
    )
    const controller = new AbortController()
    const running = lifecycle.run(framedInput([]), () => undefined, controller.signal)
    await pollUntil(() => mod.requestsOf("role.list").length > 0, POLL)
    await Bun.sleep(SETTLE_MS)
    controller.abort()
    await within(running, WAIT_LABEL)
  })
  // The only synthetic host call on load is the notice that the interrupted-run scan shows.
  expect(calls.filter((call) => call !== "synthetic")).toEqual([])
  expect(readAutoResumeMarker(root, slug)).toBeUndefined()
  expect(await stopRequested(root, slug)).toBeTruthy()
  const kept = await loadCheckpoint(root, slug)
  expect(kept?.phase).toBe("failed")
  expect(kept?.tasks["prove-the-stall"]?.[ORCHESTRATOR_SESSION_ID_KEY]).toBe(COORDINATOR_SESSION)
})

test("role state and scratch this load does not own are left alone", async () => {
  const stateRoot = await realpath(await scratch())
  await mkdir(join(stateRoot, "agent-types"), { recursive: true })
  const root = await realpath(await scratch())
  await initTestRepository(root)
  const lifecycle = await within(
    startClaudeServer(engineConfig(root, SESSION_ID), modQueue(new FakeMod()), {
      ...(await agentDeps(createClaudeHost)),
      roleStateRoot: stateRoot,
    }),
    WAIT_LABEL,
  )
  const controller = new AbortController()
  const running = lifecycle.run(framedInput([]), () => undefined, controller.signal)
  controller.abort()
  await within(running, WAIT_LABEL)
  expect(existsSync(join(stateRoot, "agent-types"))).toBe(true)
})

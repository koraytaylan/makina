/**
 * Fixtures of the suites that run roles as agents: the session API over the driver and a fake mod, a checkout, and the
 * role helpers. The start gates are passed by default, since they need the host's bubblewrap; the suites that judge
 * them pass the real ones.
 */

import { realpath } from "node:fs/promises"
import type { HostRequestPayload } from "../src/claude/bridgeRequests.ts"
import { SESSION_ID_FIELD } from "../src/claude/contract.ts"
import type { RoleAgentOptions } from "../src/claude/roleAgentState.ts"
import { createRoleAgents, type RoleAgents } from "../src/claude/roleAgents.ts"
import type { MainSessionFacts } from "../src/claude/roleContract.ts"
import { createRoleCredentials, type RoleCredentials } from "../src/claude/roleRegistry.ts"
import { createClaudeSessionApi } from "../src/claude/sessionApi.ts"
import { bindClaudeRoleRuntime } from "../src/claude/sessionRuntime.ts"
import type { AgentRoleRuntime } from "../src/claude/sessionState.ts"
import { FakeMod } from "./claudeFakeMod.ts"
import type { Api } from "./claudeSessionApiHarness.ts"
import { TMP_VARIABLE } from "./env.ts"
import { initTestRepository } from "./execution.ts"
import { pollUntil } from "./timing.ts"

/** The host's default concurrent subagent limit. */
const HOST_CEILING = 20

/** Wait budget for an agent the driver is starting. */
const SPAWN_POLL_BUDGET = { attempts: 400, intervalMs: 5 }

/** Timing that keeps a suite quick; the admission window is long, so a slow machine still answers inside it. */
const TEST_TIMING = {
  slotPollMs: 5,
  requestMs: 2000,
  probeMs: 5,
  stopSettleMs: 20,
  closeGraceMs: 50,
}

/** The driver over a fake mod, with the session API bound to it. */
interface AgentHarness {
  readonly mod: FakeMod
  readonly agents: RoleAgents
  readonly credentials: RoleCredentials
  readonly api: Api
  readonly checkout: string
  readonly stateRoot: string
  readonly notices: string[]
  readonly published: HostRequestPayload[]
  readonly dispose: () => Promise<void>
  readonly unbind: () => void
}

/** What a suite changes of a harness. */
interface AgentHarnessOptions extends Partial<Pick<RoleAgentOptions, "ceiling" | "checkStart">> {
  readonly mod?: FakeMod
  readonly timing?: RoleAgentOptions["timing"]
  /** The main session's facts the runtime reports. */
  readonly facts?: MainSessionFacts
  /** Runs the real start gates instead of passing them. */
  readonly realStartGates?: boolean
}

/** A driver, a fake mod and a checkout over fresh scratch directories. */
async function agentHarness(
  makeScratch: () => Promise<string>,
  options: AgentHarnessOptions = {},
): Promise<AgentHarness> {
  const stateRoot = await realpath(await makeScratch())
  const checkout = await realpath(await makeScratch())
  await initTestRepository(checkout)
  const mod = options.mod ?? new FakeMod()
  const credentials = createRoleCredentials()
  const notices: string[] = []
  const agents = createRoleAgents({
    queue: mod,
    credentials,
    stateRoot,
    protectedPaths: [stateRoot],
    ceiling: options.ceiling ?? HOST_CEILING,
    notify: (text) => notices.push(text),
    ...(options.realStartGates !== true && {
      checkStart: options.checkStart ?? (() => Promise.resolve()),
    }),
    timing: { ...TEST_TIMING, ...options.timing },
  })
  mod.attach(agents.receiveEvent)
  const published: HostRequestPayload[] = []
  const runtime: AgentRoleRuntime = {
    agents,
    stateRoot,
    protectedPaths: [stateRoot],
    mainFacts: () => options.facts,
    publish: (payload) => {
      published.push(payload)
    },
  }
  const unbind = bindClaudeRoleRuntime(runtime)
  const engine = createClaudeSessionApi({ sessionId: "ses_main", projectDir: checkout })
  return {
    mod,
    agents,
    credentials,
    api: engine.api as Api,
    checkout,
    stateRoot,
    notices,
    published,
    dispose: engine.dispose,
    unbind,
  }
}

/** Creates a role in the harness's checkout with its environment set. */
async function agentRole(
  h: AgentHarness,
  rules: readonly { action: string; resource: string; effect: "allow" | "deny" }[] = [
    { action: "read", resource: "*", effect: "allow" },
  ],
  task?: { readonly plan: string; readonly task: string },
  tmp = "/x",
): Promise<string> {
  const { id } = await h.api.create({
    title: "Developer: task.md",
    parentId: undefined,
    directory: h.checkout,
    model: "sonnet#high",
    rules: [...rules],
    ...(task !== undefined && { task }),
  })
  await h.api.environment?.({
    [SESSION_ID_FIELD]: id,
    variables: { [TMP_VARIABLE]: tmp },
    checkout: h.checkout,
  })
  return id
}

/** Waits until the fake host runs `count` agents, and answers the last. */
async function spawnedAgent(h: AgentHarness, count = 1) {
  await pollUntil(() => h.mod.agents.length >= count, SPAWN_POLL_BUDGET)
  const agent = h.mod.agents[count - 1]
  if (agent === undefined) {
    throw new Error(`agent ${count} was not spawned`)
  }
  return agent
}

/** Admits one turn and answers its agent. */
async function promptedAgent(h: AgentHarness, sessionId: string, id = "msg_1", text = "do it") {
  await h.api.prompt({ [SESSION_ID_FIELD]: sessionId, text, id })
  return spawnedAgent(h)
}

export type { AgentHarness }
export { agentHarness, agentRole, promptedAgent, spawnedAgent, TEST_TIMING }

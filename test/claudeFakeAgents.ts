/**
 * Fakes of the host's agent services a mod hook reaches: `withIdleRoleServices` for a mod test no role takes part in,
 * and `fakeAgentHost`, an in-memory host that spawns, lists, stops and answers messages, for the executor's own tests.
 * Nothing here starts a process or calls back into the mod, so a fake turn only ends when a test ends it.
 */

import type { ModMessage } from "../src/claude/modRoleTypes.js"
import type { RoleAgentSpec } from "../src/claude/roleWire.ts"
import { TASK_ID_KEY } from "../src/externalKeys.ts"

/** Why a fake service was called in a test that takes no role. */
function noRoleService(): Promise<never> {
  return Promise.reject(new Error("no role service is used in this test"))
}

/** A mod context's services with the ones a test with no role never reaches filled in. */
function withIdleRoleServices<
  T extends {
    readonly clock: object
    readonly fs: object
    readonly session: object
    readonly ui: object
  },
>(base: T) {
  return {
    ...base,
    ui: { view: noRoleService, ...base.ui },
    agent: { register: noRoleService, spawn: noRoleService, list: () => Promise.resolve([]) },
    tool: { call: noRoleService },
    clock: { ...base.clock, now: () => Promise.resolve(0) },
    fs: { write: noRoleService, exists: () => Promise.resolve(false), ...base.fs },
    session: {
      messages: noRoleService,
      send: noRoleService,
      version: noRoleService,
      ...base.session,
    },
  }
}

/** One agent of the fake host. */
interface FakeAgent {
  readonly id: string
  readonly type: string
  status: string
  readonly description: string
  readonly prompt: string
  name?: string
  messages: readonly ModMessage[]
}

/** How the fake host answers; each hook replaces its service's default. */
interface FakeAgentHostOptions {
  /** Answers a spawn in place of starting an agent; a throw is the host's refusal. */
  readonly spawn?: (input: { readonly subagentType: string }) => Promise<unknown>
  /** Answers a send in place of delivering it. */
  readonly send?: () => Promise<{ readonly isDelivered: false; readonly reason: string }>
  /** What TaskStop leaves the agent as; absent leaves it as it was. */
  readonly stopTo?: string
  /** Rejects every list after the first `listsBeforeFailing` calls. */
  readonly listsBeforeFailing?: number
}

/** The input of a fake spawn. */
interface FakeSpawn {
  readonly prompt: string
  readonly description: string
  readonly subagentType: string
}

/** The fake host's `agent` service over `agents`. */
function agentService(
  agents: FakeAgent[],
  registered: RoleAgentSpec[],
  options: FakeAgentHostOptions,
) {
  let lists = 0
  return {
    register: (spec: RoleAgentSpec) => {
      registered.push(spec)
      return Promise.resolve({ agent: `makina:${spec.name}` })
    },
    spawn: (input: FakeSpawn) => {
      if (options.spawn !== undefined) {
        return options.spawn(input) as Promise<never>
      }
      const agent: FakeAgent = {
        id: `agent${agents.length + 1}`,
        type: input.subagentType,
        status: "running",
        description: input.description,
        prompt: input.prompt,
        messages: [],
      }
      agents.push(agent)
      return Promise.resolve({ agentId: agent.id, model: "claude-fake-1" })
    },
    list: () => {
      lists += 1
      if (options.listsBeforeFailing !== undefined && lists > options.listsBeforeFailing) {
        return Promise.reject(new Error("the agent list is unavailable"))
      }
      return Promise.resolve(agents.map((agent) => ({ ...agent })))
    },
  }
}

/** The fake host's message services over `agents`. */
function sessionService(
  agents: FakeAgent[],
  sent: { readonly agentId: string; readonly text: string }[],
  options: FakeAgentHostOptions,
) {
  return {
    messages: ({ agentId }: { readonly agentId: string }) => {
      const agent = agents.find((candidate) => candidate.id === agentId)
      if (agent === undefined) {
        return Promise.resolve({ deny: `no agent ${agentId}` })
      }
      return Promise.resolve(agent.messages)
    },
    send: (input: { readonly to: { readonly agentId: string }; readonly text: string }) => {
      if (options.send !== undefined) {
        return options.send()
      }
      sent.push({ agentId: input.to.agentId, text: input.text })
      return Promise.resolve({ isDelivered: true as const })
    },
  }
}

/** An in-memory agent host recording what the executor asked of it. */
function fakeAgentHost(options: FakeAgentHostOptions = {}) {
  const agents: FakeAgent[] = []
  const registered: RoleAgentSpec[] = []
  const sent: { readonly agentId: string; readonly text: string }[] = []
  const stops: string[] = []
  const stop = (input: { readonly [TASK_ID_KEY]: string }) => {
    const id = input[TASK_ID_KEY]
    stops.push(id)
    const agent = agents.find((candidate) => candidate.id === id)
    if (agent !== undefined && options.stopTo !== undefined) {
      agent.status = options.stopTo
    }
    return Promise.resolve({})
  }
  return {
    agents,
    registered,
    sent,
    stops,
    services: {
      agent: agentService(agents, registered, options),
      tool: { call: stop },
      session: sessionService(agents, sent, options),
    },
  }
}

export type { FakeAgent }
export { fakeAgentHost, withIdleRoleServices }

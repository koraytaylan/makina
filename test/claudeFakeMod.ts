/**
 * A fake of the mod's end of the role wire: it answers the engine's role requests as the real executor would, over an
 * in-memory list of agents, and a test ends a turn through it. A fake agent does nothing by itself and nothing here
 * calls back into the driver except `endTurn`, so a test decides when each turn ends.
 */

import { readFile } from "node:fs/promises"
import type { HostRoleEventResult } from "../src/claude/bridgeProtocol.ts"
import { PROVEN_HOST_RELEASES } from "../src/claude/roleAgentProbe.ts"
import {
  isRoleAgentSpec,
  type RoleAgentSpec,
  type RoleRequestPayload,
} from "../src/claude/roleWire.ts"
import { ENDED_AGENT_STATUSES, type RoleAnswer } from "../src/claude/roleWireAnswers.ts"
import type { RoleTurnUsage, RoleWireEvent, TurnEndReason } from "../src/claude/roleWireEvents.ts"
import { replyParts } from "../src/claude/roleWireEvents.ts"

/** One agent the fake host runs. */
interface FakeRoleAgent {
  readonly id: string
  readonly type: string
  readonly description: string
  readonly prompts: string[]
  status: "running" | "completed" | "failed" | "killed"
  /** The admission of the turn it runs. */
  admissionId: string | undefined
}

/** How a turn ends; each field has a plain default. */
interface FakeTurnEnd {
  readonly reason?: TurnEndReason
  readonly text?: string
  readonly usage?: RoleTurnUsage | null
  readonly unread?: string
  readonly transcript?: string
  /** Leaves out the reply's part with this index, as a lost post would. */
  readonly dropPart?: number
}

/** How the fake answers; each hook replaces its request's default. */
interface FakeModOptions {
  /** The model a spawn reports; absent, the family of the registered type's pin. */
  readonly spawnedModel?: string
  /** The release `role.host` names. */
  readonly release: string | null
}

/** A release the probe trusts. */
const [PROVEN_RELEASE = ""] = PROVEN_HOST_RELEASES

/** The usage of a plain turn. */
const PLAIN_USAGE: RoleTurnUsage = {
  input: 10,
  output: 4,
  cacheRead: 3,
  cacheWrite: 2,
  model: "claude-sonnet-5",
}

/** Where an agent stands after a turn that ended so. */
const END_STATUSES: Readonly<Record<TurnEndReason, FakeRoleAgent["status"]>> = {
  answer: "completed",
  refusal: "completed",
  error: "failed",
  aborted: "killed",
}

/** A model family's full id, as the host reports it for an alias pin. */
function fullModel(model: string): string {
  if (model.startsWith("claude-")) {
    return model
  }
  return `claude-${model}-5`
}

/** A fake mod over its own agents. */
class FakeMod {
  readonly agents: FakeRoleAgent[] = []
  readonly requests: RoleRequestPayload[] = []
  /** The types registered, by full name. */
  readonly types = new Map<string, RoleAgentSpec>()
  /** The next answers per request kind, taking precedence over the defaults. */
  readonly scripted = new Map<RoleRequestPayload["kind"], (RoleAnswer | Error)[]>()
  /** Requests held until a test releases them. */
  readonly holds = new Map<RoleRequestPayload["kind"], Promise<void>>()
  /** Refused tool calls `role.refusals` reports. */
  refusals = 0
  options: FakeModOptions
  private receive: ((event: RoleWireEvent) => HostRoleEventResult) | undefined

  constructor(options: Partial<FakeModOptions> = {}) {
    this.options = { release: PROVEN_RELEASE, ...options }
  }

  /** Connects the fake to the driver's event intake. */
  attach(receive: (event: RoleWireEvent) => HostRoleEventResult): void {
    this.receive = receive
  }

  /** Queues the next answer to a kind of request; an Error rejects it. */
  script(kind: RoleRequestPayload["kind"], ...answers: (RoleAnswer | Error)[]): void {
    this.scripted.set(kind, [...(this.scripted.get(kind) ?? []), ...answers])
  }

  /** The requests of one kind, in order. */
  requestsOf<K extends RoleRequestPayload["kind"]>(
    kind: K,
  ): Extract<RoleRequestPayload, { kind: K }>[] {
    return this.requests.filter(
      (request): request is Extract<RoleRequestPayload, { kind: K }> => request.kind === kind,
    )
  }

  /** The bridge producer's call the driver makes. */
  readonly request = async (payload: unknown, signal: AbortSignal): Promise<RoleAnswer> => {
    signal.throwIfAborted()
    const request = payload as RoleRequestPayload
    this.requests.push(request)
    await this.held(request.kind, signal)
    const next = this.scripted.get(request.kind)?.shift()
    if (next instanceof Error) {
      throw next
    }
    return next ?? this.answer(request)
  }

  /** Waits out a test's hold on a kind of request; the driver's own bound ends the wait, as the real queue's does. */
  private held(kind: RoleRequestPayload["kind"], signal: AbortSignal): Promise<void> {
    const hold = this.holds.get(kind)
    if (hold === undefined) {
      return Promise.resolve()
    }
    return new Promise((release, refuse) => {
      signal.addEventListener("abort", () => refuse(signal.reason), { once: true })
      hold.then(release, refuse)
    })
  }

  /** The default answer to one request. */
  private answer(request: RoleRequestPayload): RoleAnswer | Promise<RoleAnswer> {
    switch (request.kind) {
      case "role.register":
        return this.register(request.specFile)
      case "role.spawn":
        return this.spawn(request)
      case "role.send":
        return this.send(request)
      case "role.stop":
        return this.stop(request.agentId)
      case "role.refusals":
        return { outcome: "refusals", count: this.refusals }
      case "role.host":
        return { outcome: "host", release: this.options.release }
      default:
        return {
          outcome: "listed",
          agents: this.agents.map(({ id, status }) => ({ id, status })),
          omitted: 0,
        }
    }
  }

  private async register(specFile: string): Promise<RoleAnswer> {
    const spec: unknown = JSON.parse(await readFile(specFile, "utf8"))
    if (!isRoleAgentSpec(spec)) {
      return { outcome: "failed", reason: `${specFile} is no agent type` }
    }
    const type = `makina:${spec.name}`
    this.types.set(type, spec)
    return { outcome: "registered", agent: type }
  }

  private async spawn(
    request: Extract<RoleRequestPayload, { kind: "role.spawn" }>,
  ): Promise<RoleAnswer> {
    const running = this.agents.filter(({ status }) => !ENDED_AGENT_STATUSES.has(status))
    if (running.length >= request.ceiling) {
      return { outcome: "full" }
    }
    const agent: FakeRoleAgent = {
      id: `agent${this.agents.length + 1}`,
      type: request.type,
      description: request.description,
      prompts: [await readFile(request.promptFile, "utf8")],
      status: "running",
      admissionId: request.admissionId,
    }
    this.agents.push(agent)
    const model = this.options.spawnedModel ?? fullModel(this.types.get(request.type)?.model ?? "")
    return { outcome: "spawned", agentId: agent.id, model }
  }

  private async send(
    request: Extract<RoleRequestPayload, { kind: "role.send" }>,
  ): Promise<RoleAnswer> {
    const agent = this.agents.find((candidate) => candidate.id === request.agentId)
    if (agent === undefined) {
      return { outcome: "denied", reason: `no agent ${request.agentId}` }
    }
    agent.prompts.push(await readFile(request.promptFile, "utf8"))
    agent.status = "running"
    agent.admissionId = request.admissionId
    return { outcome: "delivered" }
  }

  private stop(agentId: string): RoleAnswer {
    const agent = this.agents.find((candidate) => candidate.id === agentId)
    if (agent === undefined) {
      return { outcome: "stopped", status: null }
    }
    if (agent.status === "running") {
      agent.status = "killed"
    }
    return { outcome: "stopped", status: agent.status }
  }

  /** Ends the turn `agentId` runs, posting its reply's parts then its end. */
  endTurn(agentId: string, end: FakeTurnEnd = {}): void {
    const agent = this.agents.find((candidate) => candidate.id === agentId)
    const { receive } = this
    if (agent === undefined || receive === undefined) {
      throw new Error(`no attached agent ${agentId}`)
    }
    const { admissionId = null } = agent
    agent.admissionId = undefined
    const { reason = "answer", text = "", usage = PLAIN_USAGE } = end
    agent.status = END_STATUSES[reason]
    if (admissionId !== null) {
      for (const event of replyEvents(admissionId, text, end.dropPart)) {
        receive(event)
      }
    }
    receive({
      kind: "end",
      admissionId,
      agentId,
      turnId: `turn-${this.requests.length}`,
      reason,
      units: text.length,
      usage,
      unread: end.unread ?? null,
      transcript: end.transcript ?? null,
    })
  }
}

/** The events of a reply's parts, the one `dropped` left out. */
function replyEvents(admissionId: string, text: string, dropped?: number): RoleWireEvent[] {
  const parts = replyParts(text)
  return [...parts.entries()].flatMap(([index, part]) => {
    if (index === dropped) {
      return []
    }
    return [{ kind: "part", admissionId, index, total: parts.length, text: part }]
  })
}

export type { FakeRoleAgent, FakeTurnEnd }
export { FakeMod, PLAIN_USAGE }

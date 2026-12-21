/**
 * What the driver of role agents shares across its modules: its timing and options, its running state, its bounded
 * requests to the mod, and the two steps every path takes: stopping an agent with proof, and closing an open turn.
 */

import type { createSerializer } from "@makina/core/sequential.ts"
import type { BridgeProducer } from "./bridgeQueue.ts"
import type { RoleStartScope } from "./roleAgentLaunch.ts"
import type { createHostProof } from "./roleAgentProbe.ts"
import type { RoleWaits } from "./roleAgentShown.ts"
import type { AgentRole, AgentTurn } from "./roleAgentTurns.ts"
import type { RoleChannel } from "./roleChannel.ts"
import type { RoleCredentials } from "./roleRegistry.ts"
import type { RoleRequestPayload } from "./roleWire.ts"
import type { RoleAnswer } from "./roleWireAnswers.ts"
import { refusal } from "./sessionErrors.ts"
import { ROLE_CLOSE_GRACE_MS } from "./sessionRoleProcess.ts"
import { ADMISSION_START_WAIT_MS } from "./sessionRoleStart.ts"
import type { RoleSession } from "./sessionState.ts"

/** How long the driver waits at each step. */
interface RoleAgentTiming {
  /** How long an admission waits for its role to start. */
  readonly admissionWindowMs: number
  /** How long a spawn waits for a slot of the host's limit, which the main model's own agents share. */
  readonly spawnWaitMs: number
  /** How often a spawn at the limit looks for a free slot. */
  readonly slotPollMs: number
  /** How often a role retries while a person's stop of the session holds. */
  readonly stoppedPollMs: number
  /** How long a request waits for the mod's answer. */
  readonly requestMs: number
  /** How often the host's list is read for a turn whose end was lost; two looks in a row must agree. */
  readonly probeMs: number
  /** How long a confirmed stop waits for its turn's own end, which brings the turn's cost. */
  readonly stopSettleMs: number
  /** How long a clear or a removal waits for a running turn, and an unload for a stop. */
  readonly closeGraceMs: number
  /** How long a load waits for the mod's first answer, which can follow the engine's start by a while. */
  readonly sweepWaitMs: number
}

const ROLE_AGENT_TIMING: RoleAgentTiming = {
  admissionWindowMs: ADMISSION_START_WAIT_MS,
  spawnWaitMs: 1_800_000,
  slotPollMs: 1000,
  stoppedPollMs: 2000,
  requestMs: 60_000,
  probeMs: 30_000,
  stopSettleMs: 2000,
  closeGraceMs: ROLE_CLOSE_GRACE_MS,
  sweepWaitMs: 300_000,
}

/** What the driver needs of its engine. */
interface RoleAgentOptions extends RoleStartScope {
  readonly queue: Pick<BridgeProducer, "request">
  readonly credentials: Pick<RoleCredentials, "add" | "remove">
  /** The host's concurrent subagent limit. */
  readonly ceiling: number
  /** Shows the person one notice. */
  readonly notify: (text: string) => void
  readonly timing?: Partial<RoleAgentTiming>
}

/** A turn on its way, with its role. */
interface OpenTurn {
  readonly role: RoleSession
  readonly turn: AgentTurn
}

/** What the driver's steps share. */
interface AgentState {
  readonly options: RoleAgentOptions
  readonly timing: RoleAgentTiming
  readonly channel: RoleChannel
  /** Turns whose end has not been heard, by admission id. */
  readonly open: Map<string, OpenTurn>
  /** Roles with a spawned agent, by agent id. */
  readonly live: Map<string, RoleSession>
  /** Roles that wrote state. */
  readonly started: Set<RoleSession>
  /** One spawn at a time waits for a slot, in the order they came. */
  readonly spawnInOrder: ReturnType<typeof createSerializer>
  /** Launches accepted into `spawnInOrder` that have not finished; above one, a launch is queued. */
  launchesPending: number
  /** Proves the host build before a first spawn. */
  prove: ReturnType<typeof createHostProof>
  /** The person was told a stop of the session is holding roles back. */
  pausedNotice: boolean
  /** What roles wait for right now, as the view shows it. */
  readonly waits: RoleWaits
  watch: ReturnType<typeof setInterval> | undefined
  probing: boolean
  /** The id of the stopped role every finished role's agent is bound to, once one was retired. */
  retired: Promise<string> | undefined
}

/** Asks the mod one role request within the request bound; `signal` ends the wait sooner. */
function askMod(
  state: AgentState,
  payload: RoleRequestPayload,
  signal?: AbortSignal,
): Promise<RoleAnswer> {
  const signals = [AbortSignal.timeout(state.timing.requestMs)]
  if (signal !== undefined) {
    signals.push(signal)
  }
  return state.channel.request(payload, AbortSignal.any(signals))
}

/** The words of an answer that is not the one asked for. */
function answerReason(answer: RoleAnswer): string {
  if (answer.outcome === "denied" || answer.outcome === "failed") {
    return answer.reason
  }
  if (answer.outcome === "unconfirmed") {
    return `it is still ${answer.status}`
  }
  return answer.outcome
}

/** Stops `agentId` and confirms it; an answer that confirms nothing refuses, so no checkout is judged under it. */
async function stopAgent(state: AgentState, agentId: string, signal?: AbortSignal): Promise<void> {
  const answer = await askMod(state, { kind: "role.stop", agentId }, signal)
  if (answer.outcome !== "stopped") {
    throw refusal(`role agent ${agentId} could not be confirmed stopped: ${answerReason(answer)}`)
  }
}

/** Registers a role's type and answers its full name; a reload drops a plugin's types, so each start does this. */
async function registerType(
  state: AgentState,
  agent: AgentRole,
  signal?: AbortSignal,
): Promise<string> {
  const answer = await askMod(state, { kind: "role.register", specFile: agent.specFile }, signal)
  if (answer.outcome !== "registered") {
    throw refusal(`the host did not take a role's agent type: ${answerReason(answer)}`)
  }
  return answer.agent
}

/** Ends the look at the host's list. */
function stopWatching(state: AgentState): void {
  clearInterval(state.watch)
  state.watch = undefined
}

/** Takes one turn off the open turns; a late event for it then finds nothing. */
function closeOpenTurn(state: AgentState, turn: AgentTurn): void {
  state.open.delete(turn.id)
  if (state.open.size === 0) {
    stopWatching(state)
  }
}

export type { AgentState, OpenTurn, RoleAgentOptions, RoleAgentTiming }
export {
  answerReason,
  askMod,
  closeOpenTurn,
  ROLE_AGENT_TIMING,
  registerType,
  stopAgent,
  stopWatching,
}

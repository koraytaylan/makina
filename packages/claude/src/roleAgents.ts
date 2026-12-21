/**
 * Roles as background subagents of the session. The engine decides everything here, and the mod runs what it asks:
 * register a type, spawn, send, stop, list. A role's first prompt passes its start checks and spawns its agent behind
 * the admission window (roleAgentStart.ts); a later prompt is a send. A turn ends with the turn event the mod relays,
 * and a look at the host's list finds one whose event was lost (roleAgentWatch.ts). At unload a dying engine cannot
 * reach the mod in time, so it writes every role's stop marker first, which refuses all its tools, and the next load
 * stops and confirms the agents before it adopts any run (roleAgentStop.ts).
 */

import { randomUUID } from "node:crypto"
import { appendDiagnostic } from "@makina/core/diagnostics.ts"
import { failAfterCleanup, settleAll } from "@makina/core/dispose.ts"
import { errorMessage } from "@makina/core/errorMessage.ts"
import { ignoreRejection } from "@makina/core/noop.ts"
import { createSerializer } from "@makina/core/sequential.ts"
import type { PromptInput } from "@makina/core/sessions.ts"
import { markRoleStopped } from "./roleAgentBinding.ts"
import type { RoleTurnStart } from "./roleAgentLaunch.ts"
import { createHostProof } from "./roleAgentProbe.ts"
import { launchAgent, sendTurn } from "./roleAgentStart.ts"
import {
  type AgentState,
  askMod,
  closeOpenTurn,
  ROLE_AGENT_TIMING,
  type RoleAgentOptions,
  stopWatching,
} from "./roleAgentState.ts"
import {
  endProbe,
  removeAgentRole,
  retireRole,
  settleOrRefuse,
  stopRunning,
  sweepAgents,
  unloadAgentRole,
} from "./roleAgentStop.ts"
import {
  agentTranscript,
  endTurn,
  failedEnd,
  newAgentTurn,
  runningAgentTurn,
  settleHeardTurn,
} from "./roleAgentTurns.ts"
import { agentActivity } from "./roleAgentWatch.ts"
import { createRoleChannel, type RoleChannel, type RoleTurn } from "./roleChannel.ts"
import { ROLE_CLEANUP_LABEL } from "./roleContract.ts"
import { refusal } from "./sessionErrors.ts"
import { STILL_RUNNING_REFUSAL, settleStartingTurn, unlessAborted } from "./sessionRoleProcess.ts"
import {
  admitStartingTurn,
  awaitPendingStart,
  cancelPendingStart,
  dropFailedStart,
  startingTurn,
} from "./sessionRoleStart.ts"
import { NO_ENVIRONMENT_REFUSAL, TURN_RUNNING_REFUSAL } from "./sessionRoles.ts"
import type { RoleDriver, RoleSession, SessionContext } from "./sessionState.ts"

/** The driver of roles as agents, with what its engine calls beyond a role's own turns. */
interface RoleAgents extends RoleDriver {
  /** Takes one role event from host_role_event. */
  readonly receiveEvent: RoleChannel["receive"]
  /**
   * Writes every role's stop marker, the one thing an unloading engine can still do in its grace: from then on its
   * hook refuses all the role's tools.
   */
  readonly markStopped: () => Promise<void>
  /** Stops what an earlier engine left and confirms it; a load adopts no run until this answers true. */
  readonly sweep: (signal: AbortSignal) => Promise<boolean>
  /** Ends the watch on running turns. */
  readonly close: () => void
}

/** Records a turn no admission opened: a person typing into a role's view, which is theirs to do and stays on record. */
function recordForeignTurn(state: AgentState, heard: RoleTurn): void {
  const agent = state.live.get(heard.agentId)?.agent
  if (agent !== undefined) {
    agent.foreignTurns += 1
  }
  ignoreRejection(appendDiagnostic(`role agent ${heard.agentId} ran a turn nothing admitted`))
}

/** Takes one turn's end from the mod. */
function receiveTurn(state: AgentState, heard: RoleTurn): void {
  if (heard.admissionId === null) {
    recordForeignTurn(state, heard)
    return
  }
  const entry = state.open.get(heard.admissionId)
  const agent = entry?.role.agent
  if (entry === undefined || agent === undefined) {
    ignoreRejection(appendDiagnostic(`role agent ${heard.agentId} ended a turn nothing waits on`))
    return
  }
  closeOpenTurn(state, entry.turn)
  ignoreRejection(
    settleHeardTurn(agent, entry.turn, heard, entry.role.pin)
      .catch((error: unknown) => {
        endTurn(entry.turn, failedEnd(`a role turn could not be read: ${errorMessage(error)}`))
      })
      .finally(() => {
        agent.stopAsked = false
      }),
  )
}

/** Starts a turn on a role, with a first turn's spawn or a later turn's send; an abort meanwhile stops what ran. */
async function launchTurn(
  state: AgentState,
  start: RoleTurnStart,
  signal: AbortSignal,
): Promise<void> {
  const { role, turn, env } = start
  const { agent } = role
  if (agent?.agentId === undefined) {
    await state.prove(role, env, signal)
    await launchAgent(state, start, signal)
  } else {
    await sendTurn(state, { role, agent, turn }, signal)
  }
  if (signal.aborted) {
    await stopRunning(state, role)
    signal.throwIfAborted()
  }
}

/** Admits one turn; see {@link RoleDriver.prompt}. */
async function promptAgent(
  state: AgentState,
  role: RoleSession,
  input: PromptInput,
  signal: AbortSignal,
): Promise<{ id: string }> {
  const id = input.id ?? `msg_${randomUUID()}`
  if (role.agent?.turns.some((turn) => turn.id === id) || startingTurn(role)?.id === id) {
    return { id }
  }
  if (runningAgentTurn(role.agent) !== undefined || startingTurn(role) !== undefined) {
    throw refusal(TURN_RUNNING_REFUSAL)
  }
  const env = role.environment
  if (env === undefined) {
    throw refusal(NO_ENVIRONMENT_REFUSAL)
  }
  // A failed start no wait read belongs to a turn the core abandoned; it must never fail this one.
  dropFailedStart(role)
  const start: RoleTurnStart = { role, turn: newAgentTurn(id, input.text), env }
  await admitStartingTurn(
    role,
    {
      id,
      windowMs: state.timing.admissionWindowMs,
      launch: (_pending, startSignal) => launchTurn(state, start, startSignal),
    },
    signal,
  )
  return { id }
}

/** Waits for the role's last turn; see {@link RoleDriver.wait}. */
async function waitAgent(role: RoleSession, signal: AbortSignal): Promise<void> {
  await awaitPendingStart(role, signal)
  const turn = role.agent?.turns.at(-1)
  if (turn === undefined) {
    return
  }
  await unlessAborted(turn.settled.promise, signal)
  if (turn.lost !== undefined) {
    throw turn.lost
  }
}

/** Stops the live turn; a turn still starting is cancelled instead, and reports as interrupted. */
async function interruptAgent(
  state: AgentState,
  role: RoleSession,
  signal: AbortSignal,
): Promise<void> {
  if (!cancelPendingStart(role)) {
    await stopRunning(state, role, signal)
  }
}

/**
 * Drops a role's environment once it stopped; see {@link RoleDriver.clearEnvironment}. A role without one takes no
 * further turn, so it is retired.
 */
async function clearAgentEnvironment(
  state: AgentState,
  context: SessionContext,
  sessionId: string,
): Promise<void> {
  const role = context.roles.get(sessionId)
  if (role === undefined) {
    return
  }
  await settleStartingTurn(role)
  await settleOrRefuse(state, role, STILL_RUNNING_REFUSAL)
  role.environment = undefined
  await retireRole(state, role)
}

/** Runs one throwaway role through a first turn and answers its agent; a failure ends the role first. */
async function runProbeTurn(
  state: AgentState,
  { role, turn, env }: RoleTurnStart,
  signal: AbortSignal,
): Promise<string | undefined> {
  try {
    await launchAgent(state, { role, turn, env }, signal)
    await unlessAborted(turn.settled.promise, signal)
    return role.agent?.agentId
  } catch (error) {
    return failAfterCleanup(error, [() => endProbe(state, role)], ROLE_CLEANUP_LABEL)
  }
}

/** Creates the driver of one engine's roles. */
function createRoleAgents(options: RoleAgentOptions): RoleAgents {
  const channel = createRoleChannel(options.queue, (turn) => receiveTurn(state, turn))
  const state: AgentState = {
    options,
    timing: { ...ROLE_AGENT_TIMING, ...options.timing },
    channel,
    open: new Map(),
    live: new Map(),
    started: new Set(),
    spawnInOrder: createSerializer(),
    launchesPending: 0,
    prove: createHostProof({
      ask: (payload, signal) => askMod(state, payload, signal),
      notify: options.notify,
      runProbe: (role, env, prompt, signal) =>
        runProbeTurn(
          state,
          { role, env, turn: newAgentTurn(`msg_${randomUUID()}`, prompt) },
          signal,
        ),
      endProbe: (role) => endProbe(state, role),
    }),
    watch: undefined,
    probing: false,
    pausedNotice: false,
    waits: new Map(),
    retired: undefined,
  }
  return {
    prompt: (role, input, signal) => promptAgent(state, role, input, signal),
    wait: waitAgent,
    transcript: (role) => agentTranscript(role.agent),
    interrupt: (role, signal) => interruptAgent(state, role, signal),
    clearEnvironment: (context, sessionId) => clearAgentEnvironment(state, context, sessionId),
    remove: (context, sessionId) => removeAgentRole(state, context, sessionId),
    unload: (role) => unloadAgentRole(state, role),
    activity: agentActivity,
    receiveEvent: channel.receive,
    markStopped: () =>
      settleAll(
        [...state.started].flatMap(({ agent }) => {
          if (agent === undefined) {
            return []
          }
          return [markRoleStopped(agent.stateDir)]
        }),
        `${ROLE_CLEANUP_LABEL} stop markers failed`,
      ),
    sweep: (signal) => sweepAgents(state, signal),
    close: () => stopWatching(state),
  }
}

export type { RoleAgents }
export { createRoleAgents }

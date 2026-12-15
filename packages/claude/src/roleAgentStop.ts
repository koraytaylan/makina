/**
 * The end of a role agent: stopping a running turn with proof, forgetting a role that is over, and the sweep a load
 * runs before it adopts any run, which stops what an earlier engine left. A confirmed stop gives the turn's own end a
 * moment, since that brings its cost, then settles the turn as interrupted without it: the agent is over either way.
 */

import { randomUUID } from "node:crypto"
import { mkdir, readdir, rm } from "node:fs/promises"
import { join } from "node:path"
import {
  AGENT_BINDINGS_DIRECTORY,
  boundRoleId,
  ROLE_COMPACTIONS_DIRECTORY,
} from "@makina/claude-guard/hooks/guardSupport.ts"
import { appendDiagnostic } from "@makina/core/diagnostics.ts"
import { errorMessage } from "@makina/core/errorMessage.ts"
import { readBoundedStateFile } from "@makina/core/fsBoundedRead.ts"
import { PRIVATE_DIRECTORY_MODE, pathPresent, unlessMissing } from "@makina/core/fsPath.ts"
import { ignoreRejection } from "@makina/core/noop.ts"
import { abortableDelay } from "@makina/core/pluginLifetime.ts"
import { forEachSequentially } from "@makina/core/sequential.ts"
import { MAX_AGENT_BINDING_BYTES, markRoleStopped, writeAgentBinding } from "./roleAgentBinding.ts"
import { removeRoleState } from "./roleAgentLaunch.ts"
import { type AgentState, answerReason, closeOpenTurn, stopAgent } from "./roleAgentState.ts"
import { type AgentTurn, endTurn, failedEnd, runningAgentTurn } from "./roleAgentTurns.ts"
import { makeOwnedStateDirectory } from "./roleStateOwner.ts"
import { ENDED_AGENT_STATUSES } from "./roleWireAnswers.ts"
import { refusal } from "./sessionErrors.ts"
import { unlessAborted } from "./sessionRoleProcess.ts"
import type { RoleSession, SessionContext } from "./sessionState.ts"

/** A signal that aborts once `turn` has settled. */
function settledSignal(turn: AgentTurn): AbortSignal {
  const settled = new AbortController()
  ignoreRejection(turn.settled.promise.then(() => settled.abort()))
  return settled.signal
}

/** Stops a role's running turn and confirms it. */
async function stopRunning(
  state: AgentState,
  role: RoleSession,
  signal?: AbortSignal,
): Promise<void> {
  const { agent } = role
  const turn = runningAgentTurn(agent)
  if (agent?.agentId === undefined || turn === undefined) {
    return
  }
  agent.stopAsked = true
  state.options.notify("Stopping a role's agent.")
  try {
    await stopAgent(state, agent.agentId, signal)
  } catch (error) {
    agent.stopAsked = false
    throw error
  }
  const waits = [settledSignal(turn)]
  if (signal !== undefined) {
    waits.push(signal)
  }
  state.options.notify("Waiting for the stopped agent to settle.")
  await abortableDelay(state.timing.stopSettleMs, AbortSignal.any(waits))
  if (runningAgentTurn(agent) === turn) {
    closeOpenTurn(state, turn)
    endTurn(turn, { ...failedEnd(undefined), outcome: "interrupted" })
    agent.stopAsked = false
  }
}

/** Ends whatever the role still runs: a start is cancelled and awaited, and a live turn stopped and confirmed. */
async function endRole(state: AgentState, role: RoleSession, signal?: AbortSignal): Promise<void> {
  const { pending } = role
  pending?.controller.abort()
  if (pending !== undefined && signal !== undefined) {
    await unlessAborted(pending.settled, signal)
  }
  if (pending !== undefined) {
    state.options.notify("Waiting for a starting role's agent to settle before stopping it.")
  }
  await pending?.settled
  await stopRunning(state, role, signal)
}

/**
 * Ends what the engine holds of a role whose agent is over: its credential and its state, and its agent's binding
 * as `settleBinding` leaves it.
 */
async function releaseRole(
  state: AgentState,
  role: RoleSession,
  settleBinding: (agentId: string) => Promise<void>,
): Promise<void> {
  const { agent } = role
  state.started.delete(role)
  state.options.credentials.remove(role.sessionId)
  if (agent === undefined) {
    return
  }
  const { agentId } = agent
  if (agentId !== undefined) {
    state.live.delete(agentId)
    await settleBinding(agentId)
  }
  await removeRoleState(agent.stateDir)
}

/** Makes the engine's retired role: a state directory with its owner and its stop marker, and no rules. */
async function makeRetiredRole(stateRoot: string): Promise<string> {
  const roleId = randomUUID()
  const stateDir = join(stateRoot, roleId)
  await makeOwnedStateDirectory(stateDir)
  await mkdir(join(stateDir, ROLE_COMPACTIONS_DIRECTORY), { mode: PRIVATE_DIRECTORY_MODE })
  await markRoleStopped(stateDir)
  return roleId
}

/** The engine's retired role, made on first use; a failed making is tried again by the next retirement. */
function retiredRole(state: AgentState): Promise<string> {
  state.retired ??= makeRetiredRole(state.options.stateRoot).catch((error: unknown) => {
    state.retired = undefined
    throw error
  })
  return state.retired
}

/**
 * Retires a role that takes no further turn: its credential and its state go, and its agent is bound to the engine's
 * one retired role, which is stopped, so the hook refuses whatever the agent still does. The binding stays because
 * the guard drops a role agent's hand-back by it, and that hand-back can follow the role's finish by any time. The
 * role stays mapped, with its transcript.
 */
function retireRole(state: AgentState, role: RoleSession): Promise<void> {
  return releaseRole(state, role, async (agentId) =>
    writeAgentBinding(state.options.stateRoot, agentId, {
      roleId: await retiredRole(state),
      rulesDigest: "",
    }),
  )
}

/** Forgets a role whose agent is over: its credential, its binding and its state. */
function forgetRole(state: AgentState, role: RoleSession): Promise<void> {
  const bindings = join(state.options.stateRoot, AGENT_BINDINGS_DIRECTORY)
  return releaseRole(state, role, (agentId) => rm(join(bindings, agentId), { force: true }))
}

/** Removes a role; one whose stop could not be confirmed stays mapped, so a retried removal reaches it. */
async function removeAgentRole(
  state: AgentState,
  context: SessionContext,
  sessionId: string,
): Promise<void> {
  const role = context.roles.get(sessionId)
  if (role === undefined) {
    return
  }
  context.roles.delete(sessionId)
  try {
    await endRole(state, role)
  } catch (error) {
    context.roles.set(sessionId, role)
    throw error
  }
  await forgetRole(state, role)
}

/**
 * Ends a role at unload. The mod may be gone by now, so a stop that is not confirmed in the grace keeps the role's
 * state: its stop marker refuses its tools until the next load stops the agent.
 */
async function unloadAgentRole(state: AgentState, role: RoleSession): Promise<void> {
  try {
    await endRole(state, role, AbortSignal.timeout(state.timing.closeGraceMs))
  } catch (error) {
    await appendDiagnostic(
      `role ${role.sessionId} was left for the next load: ${errorMessage(error)}`,
    )
    return
  }
  await retireRole(state, role)
}

/** Removes every binding whose role is gone; its agent's hook refuses all it does either way. */
async function pruneBindings(stateRoot: string): Promise<void> {
  const directory = join(stateRoot, AGENT_BINDINGS_DIRECTORY)
  const names = await unlessMissing(readdir(directory), [])
  await forEachSequentially(names, async (name) => {
    const path = join(directory, name)
    const roleId = boundRoleId((await readBoundedStateFile(path, MAX_AGENT_BINDING_BYTES)) ?? "")
    if (roleId === undefined || !(await pathPresent(join(stateRoot, roleId)))) {
      await rm(path, { force: true })
    }
  })
}

/**
 * Stops every role agent of this session with no live role and confirms it, and says whether all were, then removes
 * the bindings of roles that are gone. Anything that fails answers false, which keeps every resume marker.
 */
async function sweepAgents(state: AgentState, signal: AbortSignal): Promise<boolean> {
  try {
    const wait = AbortSignal.any([signal, AbortSignal.timeout(state.timing.sweepWaitMs)])
    const answer = await state.channel.request({ kind: "role.list" }, wait)
    if (answer.outcome !== "listed") {
      throw refusal(answerReason(answer))
    }
    const orphans = answer.agents.filter(
      ({ id, status }) => !(ENDED_AGENT_STATUSES.has(status) || state.live.has(id)),
    )
    if (orphans.length > 0) {
      state.options.notify(`Stopping ${orphans.length} role agent(s) left by an earlier engine.`)
    }
    await forEachSequentially(orphans, ({ id }) => stopAgent(state, id, signal))
    await pruneBindings(state.options.stateRoot)
    return true
  } catch (error) {
    await appendDiagnostic(`role agents could not be swept: ${errorMessage(error)}`)
    state.options.notify(`Role agents could not be swept: ${errorMessage(error)}`)
    return false
  }
}

/** Ends a probe's throwaway role, retiring its binding until pruning. */
async function endProbe(state: AgentState, role: RoleSession): Promise<void> {
  await endRole(state, role)
  await retireRole(state, role)
}

/** Waits for a role's running turn within the grace, then refuses while it still runs. */
async function settleOrRefuse(
  state: AgentState,
  role: RoleSession,
  stillRunning: string,
): Promise<void> {
  const turn = runningAgentTurn(role.agent)
  if (turn === undefined) {
    return
  }
  const grace = AbortSignal.timeout(state.timing.closeGraceMs)
  await unlessAborted(turn.settled.promise, grace).catch(() => undefined)
  if (runningAgentTurn(role.agent) === turn) {
    throw refusal(stillRunning)
  }
}

export {
  endProbe,
  removeAgentRole,
  retireRole,
  settleOrRefuse,
  stopRunning,
  sweepAgents,
  unloadAgentRole,
}

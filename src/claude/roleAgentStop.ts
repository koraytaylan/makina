/**
 * The end of a role agent: stopping a running turn with proof, forgetting a role that is over, and the sweep a load
 * runs before it adopts any run, which stops what an earlier engine left. A confirmed stop gives the turn's own end a
 * moment, since that brings its cost, then settles the turn as interrupted without it: the agent is over either way.
 */

import { readdir, rm } from "node:fs/promises"
import { join } from "node:path"
import { AGENT_BINDINGS_DIRECTORY, boundRoleId } from "../../claude-guard/hooks/guardSupport.ts"
import { appendDiagnostic } from "../diagnostics.ts"
import { errorMessage } from "../errorMessage.ts"
import { readBoundedStateFile } from "../fsBoundedRead.ts"
import { pathPresent, unlessMissing } from "../fsPath.ts"
import { ignoreRejection } from "../noop.ts"
import { abortableDelay } from "../pluginLifetime.ts"
import { forEachSequentially } from "../sequential.ts"
import { removeRoleState } from "./roleAgentLaunch.ts"
import { type AgentState, answerReason, closeOpenTurn, stopAgent } from "./roleAgentState.ts"
import { type AgentTurn, endTurn, failedEnd, runningAgentTurn } from "./roleAgentTurns.ts"
import { ENDED_AGENT_STATUSES } from "./roleWireAnswers.ts"
import { refusal } from "./sessionErrors.ts"
import { unlessAborted } from "./sessionRoleProcess.ts"
import type { RoleSession, SessionContext } from "./sessionState.ts"

/** Byte bound on a binding file. */
const MAX_BINDING_BYTES = 1024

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
  await stopAgent(state, agent.agentId, signal)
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

/** Forgets a role whose agent is over: its credential, its binding and its state. */
async function forgetRole(state: AgentState, role: RoleSession): Promise<void> {
  const { options } = state
  const { agent } = role
  state.started.delete(role)
  options.credentials.remove(role.sessionId)
  if (agent === undefined) {
    return
  }
  const { agentId } = agent
  if (agentId !== undefined) {
    state.live.delete(agentId)
    await rm(join(options.stateRoot, AGENT_BINDINGS_DIRECTORY, agentId), { force: true })
  }
  await removeRoleState(agent.stateDir)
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
  await forgetRole(state, role)
}

/** Removes every binding whose role is gone; its agent's hook refuses all it does either way. */
async function pruneBindings(stateRoot: string): Promise<void> {
  const directory = join(stateRoot, AGENT_BINDINGS_DIRECTORY)
  const names = await unlessMissing(readdir(directory), [])
  await forEachSequentially(names, async (name) => {
    const path = join(directory, name)
    const roleId = boundRoleId((await readBoundedStateFile(path, MAX_BINDING_BYTES)) ?? "")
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

/** Ends a probe's throwaway role, whatever became of it. */
async function endProbe(state: AgentState, role: RoleSession): Promise<void> {
  await endRole(state, role)
  await forgetRole(state, role)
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

export { endProbe, removeAgentRole, settleOrRefuse, stopRunning, sweepAgents, unloadAgentRole }

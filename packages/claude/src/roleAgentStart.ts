/**
 * Starting a role agent's turn: a first turn passes the role's start checks and spawns its agent once the host has a
 * slot, in the order the roles came, and a later turn is a send, which resumes an agent that has ended. A queued spawn
 * is never aborted, since it may already run: an abort is read between attempts, and what a late one left running is
 * stopped.
 */

import { rm } from "node:fs/promises"
import { roleSpawnDescription } from "@makina/claude-guard/hooks/guardSupport.ts"
import { PRODUCT_NAME } from "@makina/core/commandText.ts"
import { failAfterCleanup } from "@makina/core/dispose.ts"
import { abortableDelay } from "@makina/core/pluginLifetime.ts"
import { REPEAT, repeatSequentially } from "@makina/core/sequential.ts"
import {
  bindAgent,
  prepareRoleAgent,
  type RoleTurnStart,
  writePromptFile,
} from "./roleAgentLaunch.ts"
import { joinWait, type RoleWait } from "./roleAgentShown.ts"
import {
  type AgentState,
  answerReason,
  askMod,
  closeOpenTurn,
  registerType,
  stopAgent,
} from "./roleAgentState.ts"
import { type AgentRole, type AgentTurn, endTurn, failedEnd } from "./roleAgentTurns.ts"
import { watchTurns } from "./roleAgentWatch.ts"
import { ROLE_CLEANUP_LABEL } from "./roleContract.ts"
import type { RoleRequestPayload, RoleSpawnRequest } from "./roleWire.ts"
import { type RoleAnswer, SESSION_STOPPED_DENIAL } from "./roleWireAnswers.ts"
import { recordTaskAgent, recordTaskStage } from "./runBoard.ts"
import { refusal } from "./sessionErrors.ts"
import { modelMatches } from "./sessionModel.ts"
import type { RoleSession } from "./sessionState.ts"

/** What the person is told once, since only they can lift the host's stop. */
const SESSION_STOPPED_NOTICE = `${PRODUCT_NAME} is paused: the session was stopped, so Claude Code will not start its next role. Send any message here and the run continues.`

/** The same, as the view holds it while the roles wait: short enough for its one line. */
const PAUSED_WAIT: RoleWait = {
  key: "stopped",
  start: {
    person: true,
    name: "Session",
    running: "Paused",
    title: "The session was stopped",
    note: "No role can start. Send any message here and the run continues.",
    keeps: false,
    stoppable: false,
  },
}

/**
 * Asks until the host's answer is not the stop a person's Esc leaves on the session, which the mod
 * states as the denial's kind; no text of the host is read here. A stop of the session is no failure
 * of the role, so no retry budget pays for it: the role waits until input lifts it or its run stops,
 * and the person is told once, while the view shows that the role's checkout waits for them. A denial
 * that states no kind is a plain one and is answered at once.
 */
async function askWhileSessionStopped(
  state: AgentState,
  checkout: string,
  ask: () => Promise<RoleAnswer>,
  signal: AbortSignal,
): Promise<RoleAnswer> {
  let leave: (() => Promise<void>) | undefined
  try {
    return await repeatSequentially(async () => {
      signal.throwIfAborted()
      const answer = await ask()
      if (answer.outcome !== "denied" || answer.kind !== SESSION_STOPPED_DENIAL) {
        state.pausedNotice = false
        return answer
      }
      if (!state.pausedNotice) {
        state.pausedNotice = true
        state.options.notify(SESSION_STOPPED_NOTICE)
      }
      leave ??= joinWait(state.waits, checkout, PAUSED_WAIT)
      await abortableDelay(state.timing.stoppedPollMs, signal)
      return REPEAT
    })
  } finally {
    await leave?.()
  }
}

/** The view's words for a role that waits for a free slot of the host's `ceiling` agents. */
function slotWait(ceiling: number): RoleWait {
  let agents = "agents"
  if (ceiling === 1) {
    agents = "agent"
  }
  return {
    key: "slot",
    start: {
      name: "Role start",
      running: "Waiting for an agent slot",
      title: "A role waits for the host",
      note: `The host runs up to ${ceiling} ${agents} at once; the next role starts when one is free.`,
      keeps: false,
      stoppable: false,
    },
  }
}

/** Spawns one agent once the host has a slot for it, within the wait bound. */
async function spawnWhenFree(
  state: AgentState,
  checkout: string,
  request: RoleSpawnRequest,
  signal: AbortSignal,
): Promise<RoleAnswer> {
  const { timing } = state
  const deadline = Date.now() + timing.spawnWaitMs
  let leave: (() => Promise<void>) | undefined
  try {
    return await repeatSequentially(async () => {
      signal.throwIfAborted()
      const answer = await askWhileSessionStopped(
        state,
        checkout,
        () => askMod(state, request),
        signal,
      )
      if (answer.outcome !== "full") {
        return answer
      }
      if (leave === undefined) {
        // Said once, when a poll first finds the host's slots full, so the chat never waits silently.
        leave = joinWait(state.waits, checkout, slotWait(request.ceiling))
        state.options.notify(
          `Waiting for a free host agent slot (the host runs up to ${request.ceiling}).`,
        )
      }
      if (Date.now() >= deadline) {
        throw refusal(`no slot of the host's ${request.ceiling} agents came free for a role`)
      }
      await abortableDelay(timing.slotPollMs, signal)
      return REPEAT
    })
  } finally {
    await leave?.()
  }
}

/** Makes a spawned agent the role's: its binding lets its hook answer, and its first turn goes on the record. */
async function adoptAgent(
  state: AgentState,
  { role, turn }: RoleTurnStart,
  spawned: { readonly agentId: string; readonly model: string },
  rulesDigest: string,
): Promise<void> {
  const { agent, task, pin } = role
  if (agent === undefined) {
    throw refusal("a role agent was spawned for a role with no state")
  }
  const { agentId, model } = spawned
  agent.agentId = agentId
  agent.lastActivityAt = Date.now()
  state.live.set(agentId, role)
  try {
    await bindAgent(state.options, role, agentId, rulesDigest)
  } catch (error) {
    agent.agentId = undefined
    state.live.delete(agentId)
    return failAfterCleanup(error, [() => stopAgent(state, agentId)], ROLE_CLEANUP_LABEL)
  }
  agent.turns.push(turn)
  watchTurns(state)
  if (task !== undefined) {
    recordTaskAgent(task, agentId)
  }
  if (!modelMatches(model, pin.model)) {
    closeOpenTurn(state, turn)
    endTurn(turn, failedEnd(`a role pinned to ${pin.model} was started on ${model}`))
    await stopAgent(state, agentId)
  }
}

/** Runs `work` with the turn open and its prompt in its file, which the mod reads before it answers. */
async function withPromptFile(
  state: AgentState,
  { role, turn }: Pick<RoleTurnStart, "role" | "turn">,
  agent: AgentRole,
  work: (promptFile: string) => Promise<void>,
): Promise<void> {
  const promptFile = await writePromptFile(agent.stateDir, turn.id, turn.text)
  state.open.set(turn.id, { role, turn })
  try {
    await work(promptFile)
  } catch (error) {
    closeOpenTurn(state, turn)
    throw error
  } finally {
    await rm(promptFile, { force: true })
  }
}

/** Runs a role's first turn: its start checks, its state, and its agent once the host has a slot. */
async function launchAgent(
  state: AgentState,
  start: RoleTurnStart,
  signal: AbortSignal,
): Promise<void> {
  const { options } = state
  const { role, turn } = start
  // The place in line is taken on arrival, before the start checks, so a role whose checks
  // finish sooner never takes a slot ahead of one that came earlier.
  const {
    promise: requested,
    resolve: request,
    reject: withdraw,
  } = Promise.withResolvers<RoleSpawnRequest>()
  state.launchesPending += 1
  if (state.launchesPending > 1) {
    const queued = `Queuing the launch of role ${role.sessionId} behind earlier role starts.`
    state.options.notify(queued)
    if (role.task !== undefined) {
      recordTaskStage({ ...role.task, root: role.checkout, notice: queued, at: Date.now() })
    }
  }
  const spawned = state.spawnInOrder(async () =>
    spawnWhenFree(state, role.checkout, await requested, signal),
  )
  // A launch that fails before its request withdraws it; the failure is its own, thrown below.
  spawned.then(launchFinished(state), launchFinished(state))
  try {
    const credential = options.credentials.add(role.sessionId)
    const prepared = await prepareRoleAgent(options, { ...start, credential }, signal).catch(
      (error: unknown) => {
        options.credentials.remove(role.sessionId)
        throw error
      },
    )
    const { agent } = prepared
    role.agent = agent
    state.started.add(role)
    await withPromptFile(state, start, agent, async (promptFile) => {
      state.options.notify(`Starting ${role.title}'s agent.`)
      request({
        kind: "role.spawn",
        admissionId: turn.id,
        type: await registerType(state, agent, signal),
        description: roleSpawnDescription(role.title, role.sessionId),
        promptFile,
        ceiling: options.ceiling,
      })
      const answer = await spawned
      if (answer.outcome !== "spawned") {
        throw refusal(`the host did not start a role's agent: ${answerReason(answer)}`)
      }
      await adoptAgent(state, start, answer, prepared.rulesDigest)
    })
  } finally {
    // Settling a request already made does nothing; an unmade one frees the place for the next role.
    withdraw(new Error("the role's launch ended before it asked for a slot"))
  }
}

/** Delivers a later turn to a role's agent. */
function sendTurn(
  state: AgentState,
  target: { role: RoleSession; agent: AgentRole; turn: AgentTurn },
  signal: AbortSignal,
): Promise<void> {
  const { role, agent, turn } = target
  return withPromptFile(state, { role, turn }, agent, async (promptFile) => {
    await registerType(state, agent, signal)
    const request: RoleRequestPayload = {
      kind: "role.send",
      admissionId: turn.id,
      agentId: agent.agentId ?? "",
      promptFile,
    }
    const bound = AbortSignal.any([signal, AbortSignal.timeout(state.timing.spawnWaitMs)])
    const answer = await askWhileSessionStopped(
      state,
      role.checkout,
      () => askMod(state, request),
      bound,
    )
    if (answer.outcome !== "delivered") {
      throw refusal(`the host did not take a role's turn: ${answerReason(answer)}`)
    }
    agent.lastActivityAt = Date.now()
    agent.turns.push(turn)
    watchTurns(state)
  })
}

/** The settlement of one queued launch: it no longer waits behind any other. */
function launchFinished(state: { launchesPending: number }): () => void {
  return () => {
    state.launchesPending -= 1
  }
}

export { launchAgent, sendTurn }

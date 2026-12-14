/**
 * The mod's executor of role agents. The engine decides everything; this module only runs what it asks on the host's
 * agent services: register a type, spawn, send, stop, list. It never throws at the loop, which would apply a request
 * again and start a second agent, so a failure is an answer. A role's type stays hidden from the model, but for the
 * one send that needs it offered, and no model may stop or message a role.
 */

import { isRoleAgentType } from "../../claude-guard/hooks/guardSupport.ts"
import { errorMessage, plainCauseText } from "../../core/src/errorMessage.ts"
import { excerpt } from "../../core/src/excerpt.ts"
import {
  AGENT_ID_KEY,
  AGENT_TYPE_KEY,
  SHELL_ID_KEY,
  TASK_ID_KEY,
  TRANSCRIPT_PATH_KEY,
} from "../../core/src/externalKeys.ts"
import { parseJsonText } from "../../core/src/jsonSpans.ts"
import { REPEAT, repeatSequentially } from "../../core/src/sequential.ts"
import {
  dispatchTurn,
  rememberAgentTranscript,
  roleMemory,
  settleEarlyTurnEnds,
} from "./modRoleTurns.ts"
import { logDebug, sleepFor } from "./modSupport.ts"
import type { ModHookContext, ModOn, ModToolCall } from "./modTypes.js"
import {
  isRoleAgentSpec,
  type RoleRequestPayload,
  type RoleSendRequest,
  type RoleSpawnRequest,
} from "./roleWire.ts"
import {
  type AgentStatus,
  ENDED_AGENT_STATUSES,
  type ListedRoleAgent,
  MAX_LISTED_ROLE_AGENTS,
  MAX_ROLE_REASON_CHARACTERS,
  type RoleAnswer,
  SESSION_STOPPED_DENIAL,
} from "./roleWireAnswers.ts"

/** The statuses of an agent that holds one of the host's concurrent slots. */
const SLOT_STATUSES: ReadonlySet<string> = new Set(["pending", "running", "waiting"])

/** How often a stop rereads the agent list, and how many times before it answers unconfirmed: a stop lands in ms. */
const STOP_CONFIRM_POLL_MS = 50
const STOP_CONFIRM_POLLS = 100

/** The refusal a model reads when it aims SendMessage or TaskStop at a role. */
const ROLE_DENY_MESSAGE =
  "This agent is a Makina role, driven by the engine; only the mod reaches it."
/** The refusal of such a call when the check itself failed, so it fails closed. */
const ROLE_CHECK_FAILED_MESSAGE = "Makina could not check this call's target, so it was refused."

/**
 * The host's whole sentence for a session a person stopped: it starts no agent and resumes none until someone sends
 * input. A spawn is denied with it alone and a send with it after the host's own words, so it is looked for in the
 * text; another sentence of the host shares its first words, so nothing shorter is.
 */
const SESSION_STOPPED_SENTENCE = "the session was stopped and nobody has sent input since"

/**
 * The answer of a request the host denied. Its kind is judged here alone, on the host's whole text, since the
 * reason an answer carries keeps only the two ends of a long one.
 */
function deniedAnswer(text: string): RoleAnswer {
  const reason = excerpt(text, MAX_ROLE_REASON_CHARACTERS)
  if (text.includes(SESSION_STOPPED_SENTENCE)) {
    return { outcome: "denied", reason, kind: SESSION_STOPPED_DENIAL }
  }
  return { outcome: "denied", reason }
}

/** The answer of a request that failed before or without its effect. */
function failedAnswer(error: unknown): RoleAnswer {
  return { outcome: "failed", reason: excerpt(errorMessage(error), MAX_ROLE_REASON_CHARACTERS) }
}

/** How many of this session's agents hold a slot of the host's concurrent limit. */
async function slotsTaken($: ModHookContext): Promise<number> {
  const agents = await $.agent.list()
  return agents.filter((agent) => SLOT_STATUSES.has(agent.status)).length
}

/** Registers the agent type the spec file holds. */
async function registerRoleType($: ModHookContext, specFile: string): Promise<RoleAnswer> {
  const spec = parseJsonText(await $.fs.read(specFile))
  if (!isRoleAgentSpec(spec)) {
    return { outcome: "failed", reason: `${specFile} is not an agent type's definition` }
  }
  const { agent } = await $.agent.register(spec)
  return { outcome: "registered", agent }
}

/**
 * Starts one role agent. A spawn over the host's limit throws with no queue, and that is told apart by the count of
 * agents, never by the host's text: at the limit the engine waits for a slot, and below it the spawn failed.
 */
async function spawnRole(
  $: ModHookContext,
  request: RoleSpawnRequest,
  signal: AbortSignal,
): Promise<RoleAnswer> {
  if ((await slotsTaken($)) >= request.ceiling) {
    return { outcome: "full" }
  }
  const memory = roleMemory()
  const prompt = await $.fs.read(request.promptFile)
  memory.spawning += 1
  try {
    const spawned = await $.agent.spawn({
      prompt,
      description: request.description,
      subagentType: request.type,
    })
    if (spawned.deny !== undefined) {
      return deniedAnswer(spawned.deny)
    }
    if (spawned.agentId === undefined) {
      return { outcome: "failed", reason: `the host started no agent of type ${request.type}` }
    }
    memory.admissions.set(spawned.agentId, request.admissionId)
    return { outcome: "spawned", agentId: spawned.agentId, model: spawned.model }
  } catch (error) {
    if ((await slotsTaken($)) >= request.ceiling) {
      return { outcome: "full" }
    }
    return failedAnswer(error)
  } finally {
    memory.spawning -= 1
    settleEarlyTurnEnds($, signal)
  }
}

/**
 * Delivers one later turn. The host refuses a send to a type it does not offer, so the offer opens around this one
 * send: the agent's admission is set first, since the turn can end before the send answers.
 */
async function sendToRole($: ModHookContext, request: RoleSendRequest): Promise<RoleAnswer> {
  const memory = roleMemory()
  const text = await $.fs.read(request.promptFile)
  memory.admissions.set(request.agentId, request.admissionId)
  memory.offers += 1
  try {
    const sent = await $.session.send({ to: { agentId: request.agentId }, text })
    if (sent.isDelivered) {
      return { outcome: "delivered" }
    }
    memory.admissions.delete(request.agentId)
    return deniedAnswer(sent.reason)
  } catch (error) {
    memory.admissions.delete(request.agentId)
    return failedAnswer(error)
  } finally {
    memory.offers -= 1
  }
}

/** The status the host lists for an agent, or undefined once it no longer lists it. */
async function agentStatus($: ModHookContext, agentId: string): Promise<AgentStatus | undefined> {
  const agents = await $.agent.list()
  return agents.find((agent) => agent.id === agentId)?.status as AgentStatus | undefined
}

/**
 * Stops a role agent and confirms the host no longer runs it, which is what the engine needs before it judges the
 * checkout. The stop's own answer proves nothing, and fails on an agent already ended, so only the list decides. An
 * agent the host no longer lists is gone, answered with no status.
 */
async function stopRole(
  $: ModHookContext,
  agentId: string,
  signal: AbortSignal,
): Promise<RoleAnswer> {
  await $.tool.call({ tool: "TaskStop", [TASK_ID_KEY]: agentId }).catch((error: unknown) => {
    logDebug($, `the stop of role agent ${agentId} failed: ${plainCauseText(error)}`)
  })
  let polls = 0
  return repeatSequentially(async () => {
    const status = await agentStatus($, agentId)
    if (status === undefined || ENDED_AGENT_STATUSES.has(status)) {
      return { outcome: "stopped", status: status ?? null }
    }
    polls += 1
    if (polls === STOP_CONFIRM_POLLS || signal.aborted) {
      return { outcome: "unconfirmed", status }
    }
    await sleepFor($, STOP_CONFIRM_POLL_MS, signal)
    return REPEAT
  })
}

/** The session's role agents, the ones still running first, so a bound on the answer never hides a live one. */
async function listRoles($: ModHookContext): Promise<RoleAnswer> {
  const agents = await $.agent.list()
  const roles = agents
    .filter((agent) => isRoleAgentType(agent.type))
    .map(({ id, status }) => ({ id, status: status as AgentStatus }))
  const ordered: ListedRoleAgent[] = [
    ...roles.filter((agent) => !ENDED_AGENT_STATUSES.has(agent.status)),
    ...roles.filter((agent) => ENDED_AGENT_STATUSES.has(agent.status)),
  ]
  return {
    outcome: "listed",
    agents: ordered.slice(0, MAX_LISTED_ROLE_AGENTS),
    omitted: Math.max(ordered.length - MAX_LISTED_ROLE_AGENTS, 0),
  }
}

/** How many tool calls in an agent's transcript were refused. */
async function countRefusals($: ModHookContext, agentId: string): Promise<RoleAnswer> {
  const messages = await $.session.messages({ agentId })
  if ("deny" in messages) {
    return { outcome: "failed", reason: excerpt(messages.deny, MAX_ROLE_REASON_CHARACTERS) }
  }
  const uses = messages.flatMap((message) => message.toolUses)
  return { outcome: "refusals", count: uses.filter((use) => use.isError === true).length }
}

/** The release of the build the session runs on. */
async function hostRelease($: ModHookContext): Promise<RoleAnswer> {
  const { base } = await $.session.version()
  return { outcome: "host", release: base ?? null }
}

/** Runs one role request on the host. */
function executeRoleRequest(
  $: ModHookContext,
  request: RoleRequestPayload,
  signal: AbortSignal,
): Promise<RoleAnswer> {
  switch (request.kind) {
    case "role.register":
      return registerRoleType($, request.specFile)
    case "role.spawn":
      return spawnRole($, request, signal)
    case "role.send":
      return sendToRole($, request)
    case "role.stop":
      return stopRole($, request.agentId, signal)
    case "role.refusals":
      return countRefusals($, request.agentId)
    case "role.host":
      return hostRelease($)
    default:
      return listRoles($)
  }
}

/** Runs one role request and answers what it came to; a failure is that answer, so the loop never applies it twice. */
async function applyRoleRequest(
  $: ModHookContext,
  request: RoleRequestPayload,
  signal: AbortSignal,
): Promise<RoleAnswer> {
  try {
    return await executeRoleRequest($, request, signal)
  } catch (error) {
    return failedAnswer(error)
  }
}

/** Whether a call's target text names one of the session's role agents, by id or by name. */
async function aimsAtRoleAgent($: ModHookContext, e: ModToolCall): Promise<boolean> {
  let target: unknown
  if (e.tool === "TaskStop") {
    target = e[TASK_ID_KEY] ?? e[SHELL_ID_KEY]
  } else if (e.tool === "SendMessage") {
    target = e.to
  }
  if (target === undefined) {
    return false
  }
  const text = JSON.stringify(target)
  const agents = await $.agent.list()
  return agents.some(
    ({ id, name, type }) =>
      isRoleAgentType(type) &&
      ((id !== "" && text.includes(id)) ||
        (name !== undefined && name !== "" && text.includes(name))),
  )
}

/** Registers the role hooks: role types stay hidden from the model, and each role turn's end goes to the engine. */
function registerRoleHooks(on: ModOn, signal: AbortSignal): void {
  on("agent.offer", (_context, e, next) => {
    if (isRoleAgentType(e.agent) && roleMemory().offers === 0) {
      return Promise.resolve({ isOffered: false })
    }
    return next(e)
  }).catch((_context, e, next) => {
    if (next.called) {
      return next(e)
    }
    return { isOffered: false }
  })
  on("classic.SubagentStart", (_context, e, next) => {
    if (isRoleAgentType(e[AGENT_TYPE_KEY])) {
      rememberAgentTranscript(e[AGENT_ID_KEY], e[TRANSCRIPT_PATH_KEY])
    }
    return next(e)
  })
  on("turn.complete", ($, e, next) => {
    if (e.agentId !== undefined) {
      const { agentId, turnId, reason, usage } = e
      dispatchTurn($, { agentId, turnId, reason, usage }, signal)
    }
    return next(e)
  })
}

export {
  aimsAtRoleAgent,
  applyRoleRequest,
  ROLE_CHECK_FAILED_MESSAGE,
  ROLE_DENY_MESSAGE,
  registerRoleHooks,
  STOP_CONFIRM_POLLS,
}

/**
 * The look at the host's agent list that finds a turn whose end was lost. A mod reload or a failed relay can leave an
 * agent over with its turn open, and no event will come. An agent seen over twice in a row is lost, since one look can
 * fall between a send and the resume it starts, or while a relay is on its way. A list that cannot be read proves
 * nothing.
 */

import { readdir, readFile, stat } from "node:fs/promises"
import { join } from "node:path"
import { ignoreRejection } from "@makina/core/noop.ts"
import {
  type AgentState,
  askMod,
  closeOpenTurn,
  type OpenTurn,
  stopWatching,
} from "./roleAgentState.ts"
import { loseTurn } from "./roleAgentTurns.ts"
import { stateFiles } from "./roleProcessStateFiles.ts"
import { shellJobsDirectory } from "./roleShellJobs.ts"
import { ENDED_AGENT_STATUSES, type RoleAnswer } from "./roleWireAnswers.ts"
import type { RoleSession } from "./sessionState.ts"

/** The agent statuses that say a turn is over, though a subagent ends `completed` and only a teammate idles. */
const TURN_OVER_STATUSES: ReadonlySet<string> = new Set([...ENDED_AGENT_STATUSES, "idle"])

/** Whether a listing shows that `agentId` runs no turn; an agent past the listing's bound is not judged. */
function showsTurnOver(
  answer: Extract<RoleAnswer, { readonly outcome: "listed" }>,
  agentId: string,
): boolean {
  const listed = answer.agents.find((agent) => agent.id === agentId)
  if (listed === undefined) {
    return answer.omitted === 0
  }
  return TURN_OVER_STATUSES.has(listed.status)
}

/** Judges one open turn by a listing. A turn not yet delivered to its agent, or one being stopped, is not judged. */
function judgeOpenTurn(
  state: AgentState,
  { role, turn }: OpenTurn,
  answer: Extract<RoleAnswer, { readonly outcome: "listed" }>,
): void {
  const { agent } = role
  const agentId = agent?.agentId
  if (agentId === undefined || agent?.stopAsked || !agent?.turns.includes(turn)) {
    return
  }
  const over = showsTurnOver(answer, agentId)
  if (over && turn.endSeen) {
    closeOpenTurn(state, turn)
    loseTurn(turn, `role agent ${agentId} ended with no word of its turn`)
  }
  turn.endSeen = over
}

/** One look at the list, for every open turn. */
async function probeTurns(state: AgentState): Promise<void> {
  if (state.open.size === 0) {
    stopWatching(state)
    return
  }
  if (state.probing) {
    return
  }
  state.probing = true
  try {
    const answer = await askMod(state, { kind: "role.list" }).catch(() => undefined)
    if (answer?.outcome === "listed") {
      for (const entry of [...state.open.values()]) {
        judgeOpenTurn(state, entry, answer)
      }
    }
  } finally {
    state.probing = false
  }
}

/** Starts the look at the list, once, for as long as a turn is open. */
function watchTurns(state: AgentState): void {
  state.watch ??= setInterval(() => {
    ignoreRejection(probeTurns(state))
  }, state.timing.probeMs)
  state.watch.unref()
}

/**
 * Host-observed activity token for a role agent's open turn: combines the agent's last turn transition,
 * the `rules.json` mtime touched by PreToolUse hooks, and any running background shell job.
 */
async function agentActivity(role: RoleSession): Promise<string | undefined> {
  const { agent, environment } = role
  if (agent === undefined) {
    return undefined
  }
  const rulesMtime = await stat(stateFiles(agent.stateDir).rules).then(
    (info) => Math.trunc(info.mtimeMs),
    () => 0,
  )
  const busy = await hasRunningShellJob(environment)
  let state = "idle"
  if (busy) {
    state = "busy"
  }
  return `${Math.max(agent.lastActivityAt, rulesMtime)}:${state}`
}

async function hasRunningShellJob(
  environment: Readonly<Record<string, string>> | undefined,
): Promise<boolean> {
  if (environment === undefined) {
    return false
  }
  const jobs = shellJobsDirectory(environment)
  if (jobs === undefined) {
    return false
  }
  try {
    const entries = await readdir(jobs)
    const states = await Promise.all(
      entries.map((entry) => readFile(join(jobs, entry, "state"), "utf8").catch(() => "")),
    )
    return states.some((state) => state.trim() === "running")
  } catch {
    return false
  }
}

export { agentActivity, watchTurns }

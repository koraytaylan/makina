/**
 * The agents at work in a run's card: each role session of a task, of the integration or of a repair,
 * and each gate that judges it, as one row apiece. A card has one stage and one note, so three
 * reviewers of one task, or a gate queued for a slot, show only through these rows. The rows are
 * observations the host reports: nothing here starts, stops or judges any work.
 */

import { codePointPrefix } from "./excerpt.ts"
import { isFiniteNumber, isPlainRecord } from "./record.ts"

/** Rows one card keeps; past it the row that entered its state longest ago goes first. */
const MAX_CARD_AGENTS = 12

/** Characters of a row's id, role, note or model; longer text is cut when a report is taken. */
const MAX_CARD_AGENT_TEXT_CHARACTERS = 240

/** What a row is: a role's session, or a gate of a sweep. */
type CardAgentKind = "role" | "gate"

/** Where a row stands. The last three are an end. */
type CardAgentState = "queued" | "running" | "done" | "failed" | "stopped"

/**
 * One agent of a card. `id` is a role session's id or a gate's name, `role` the role's name or the
 * gate's name, and `note` what it works on, one bounded line. `at` is when the row entered its
 * state and `startedAt` when it began running, kept through the states of one run of it.
 */
interface CardAgent {
  readonly id: string
  readonly kind: CardAgentKind
  readonly role: string
  readonly note?: string
  readonly model?: string
  readonly state: CardAgentState
  readonly at: number
  readonly startedAt?: number
  /** A role row that ended failed or stopped and has outlived one stage change. */
  readonly carried?: true
}

/** One report about an agent: its row as of now, without the clocks the card keeps. */
type AgentReport = Omit<CardAgent, "startedAt" | "carried">

const AGENT_KINDS: ReadonlySet<unknown> = new Set<CardAgentKind>(["role", "gate"])

const AGENT_STATES: ReadonlySet<unknown> = new Set<CardAgentState>([
  "queued",
  "running",
  "done",
  "failed",
  "stopped",
])

const ENDED_STATES: ReadonlySet<CardAgentState> = new Set(["done", "failed", "stopped"])

const AGENT_KEYS: ReadonlySet<string> = new Set([
  "id",
  "kind",
  "role",
  "note",
  "model",
  "state",
  "at",
  "startedAt",
  "carried",
])

/** A run of white space, which a one-line text turns into a single space. */
const WHITE_SPACE = /\s+/gu

/** A line break, which no row's text holds. */
const LINE_BREAK = /[\r\n]/u

/** Whether `state` is an end of a row. */
function agentEnded(state: CardAgentState): boolean {
  return ENDED_STATES.has(state)
}

/** `text` on one line and within the row bound; absent stays absent. */
function oneLine(text: string | undefined): string | undefined {
  if (text === undefined) {
    return undefined
  }
  return codePointPrefix(
    text.replace(WHITE_SPACE, () => " ").trim(),
    MAX_CARD_AGENT_TEXT_CHARACTERS,
  )
}

/** When a row's run began: kept while the same run goes on, set when it first runs, new once an ended row starts again. */
function startOf(report: AgentReport, previous: CardAgent | undefined): number | undefined {
  const again = previous !== undefined && agentEnded(previous.state) && !agentEnded(report.state)
  if (previous?.startedAt !== undefined && !again) {
    return previous.startedAt
  }
  if (report.state === "running") {
    return report.at
  }
  return undefined
}

/** The row `report` makes, its text bounded to one line and its clocks kept from the row it replaces. */
function agentRow(report: AgentReport, previous: CardAgent | undefined): CardAgent {
  const id = codePointPrefix(report.id, MAX_CARD_AGENT_TEXT_CHARACTERS)
  const role = oneLine(report.role) ?? ""
  const note = oneLine(report.note)
  const model = oneLine(report.model)
  const startedAt = startOf(report, previous)
  return {
    id,
    kind: report.kind,
    role,
    ...(note !== undefined && note !== "" && { note }),
    ...(model !== undefined && model !== "" && { model }),
    state: report.state,
    at: report.at,
    ...(startedAt !== undefined && { startedAt }),
  }
}

/** Whether two rows are the same agent: a role session and a gate never share a row. */
function sameAgent(row: CardAgent, other: Pick<CardAgent, "id" | "kind">): boolean {
  return row.kind === other.kind && row.id === other.id
}

/** The index of the row to drop for a new one: the oldest ended row, else the oldest of all. */
function evictedIndex(agents: readonly CardAgent[]): number {
  const oldest = (indexes: readonly number[]): number =>
    indexes.reduce((best, index) => {
      if ((agents[index]?.at ?? 0) < (agents[best]?.at ?? 0)) {
        return index
      }
      return best
    }, indexes[0] ?? 0)
  const all = agents.map((_, index) => index)
  const ended = all.filter((index) => agentEnded(agents[index]?.state ?? "running"))
  if (ended.length > 0) {
    return oldest(ended)
  }
  return oldest(all)
}

/**
 * The rows after one report. A report replaces the row of the same agent where it stands, else is
 * appended; a full card first drops its oldest ended row, and its oldest row of all only when every
 * row is queued or running. A row's `startedAt` is kept from the row it replaces while the same run
 * of it goes on, and set when the row first runs.
 */
function withAgent(agents: readonly CardAgent[], report: AgentReport): readonly CardAgent[] {
  const index = agents.findIndex((held) => sameAgent(held, report))
  const previous = agents[index]
  const row = agentRow(report, previous)
  if (index >= 0) {
    return agents.map((held, at) => {
      if (at === index) {
        return row
      }
      return held
    })
  }
  const kept = [...agents]
  if (kept.length >= MAX_CARD_AGENTS) {
    kept.splice(evictedIndex(kept), 1)
  }
  return [...kept, row]
}

/**
 * What a card keeps when its stage changes: queued and running rows, every gate row (the next
 * sweep replaces a gate in place), and a role row that ended failed or stopped, for exactly one
 * stage change. A role row that ended done goes.
 */
function afterStageChange(agents: readonly CardAgent[]): readonly CardAgent[] {
  return agents.flatMap((row): CardAgent[] => {
    if (row.kind === "gate" || !agentEnded(row.state)) {
      return [row]
    }
    if (row.state === "done" || row.carried === true) {
      return []
    }
    return [{ ...row, carried: true }]
  })
}

/**
 * The agents a card keeps past a stage report, as a field to spread into the card: all of them while
 * its stage stays, what {@link afterStageChange} keeps when it `changed`, and none when none are left.
 */
function agentsAfterStage(
  agents: readonly CardAgent[] | undefined,
  changed: boolean,
): { agents?: readonly CardAgent[] } {
  let kept = agents ?? []
  if (changed) {
    kept = afterStageChange(kept)
  }
  if (kept.length === 0) {
    return {}
  }
  return { agents: kept }
}

/** Whether `text` is a row's text: bounded and on one line. */
function isAgentText(text: unknown): text is string {
  return (
    typeof text === "string" &&
    text.length <= MAX_CARD_AGENT_TEXT_CHARACTERS &&
    !LINE_BREAK.test(text)
  )
}

/** Whether `value` is a row this module wrote, as a record read back from disk must be. */
function isCardAgent(value: unknown): value is CardAgent {
  return (
    isPlainRecord(value) &&
    Object.keys(value).every((key) => AGENT_KEYS.has(key)) &&
    isAgentText(value.id) &&
    value.id !== "" &&
    AGENT_KINDS.has(value.kind) &&
    isAgentText(value.role) &&
    (value.note === undefined || isAgentText(value.note)) &&
    (value.model === undefined || isAgentText(value.model)) &&
    AGENT_STATES.has(value.state) &&
    isFiniteNumber(value.at) &&
    (value.startedAt === undefined || isFiniteNumber(value.startedAt)) &&
    (value.carried === undefined || value.carried === true)
  )
}

/** Whether `value` is the rows of one card: at most {@link MAX_CARD_AGENTS}, each valid and none twice. */
function isCardAgents(value: unknown): value is readonly CardAgent[] {
  if (!Array.isArray(value) || value.length > MAX_CARD_AGENTS || !value.every(isCardAgent)) {
    return false
  }
  const rows: readonly CardAgent[] = value
  return rows.every((row, index) => rows.findIndex((other) => sameAgent(other, row)) === index)
}

export type { AgentReport, CardAgent, CardAgentKind, CardAgentState }
export {
  afterStageChange,
  agentEnded,
  agentsAfterStage,
  isCardAgent,
  isCardAgents,
  MAX_CARD_AGENT_TEXT_CHARACTERS,
  MAX_CARD_AGENTS,
  withAgent,
}

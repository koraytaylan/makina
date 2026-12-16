/**
 * The agent rows and the tracks of a card in the Now view: a stage card's role sessions and gates, a
 * reading or planning card's readers and roles, and the named steps a card walks along.
 */
import { agentEnded, type CardAgent, MAX_CARD_AGENTS } from "./cardAgents.ts"
import { MAX_NOW_AGENTS, NOW_NOTE_CHARACTERS, NOW_TITLE_CHARACTERS } from "./nowViewBounds.ts"
import { clockText, itemLabel, oneLine } from "./nowViewText.ts"
import type { NowAgent, NowTrackStep } from "./nowViewTypes.ts"
import { ITEM_ROW_ID, taskRowId } from "./readingCard.ts"
import type { StageCard } from "./stageRecord.ts"
import type { WorkRow } from "./workCardShape.ts"

/** What a gate waiting for a slot says. */
const QUEUED_GATE_NOTE = "waiting for a free slot"
/** What a reader row says before its reader is done. */
const READING_NOTE = "reading"
const QUEUED_READER_NOTE = "waiting for a free slot"
const FRESH_READER_NOTE = "fresh reader"
const AGENT_AGAIN_NOTE = "read again"
/** The prefix of the id of the row of a sub-item's reader. */
const TASK_ROW_PREFIX = taskRowId("")
/** What the row of the item's own reader is called. */
const ITEM_READER_NAME = "item"

/** The rows kept and the count left out: ended rows go first, and the rows keep their order. */
function boundedAgents(rows: readonly NowAgent[]): { agents: NowAgent[]; more: number } {
  const over = rows.length - MAX_NOW_AGENTS
  if (over <= 0) {
    return { agents: [...rows], more: 0 }
  }
  const dropped = new Set<number>()
  rows.forEach((row, index) => {
    const ended = row.state === "done" || row.state === "failed" || row.state === "stopped"
    if (ended && dropped.size < over) {
      dropped.add(index)
    }
  })
  rows.forEach((_, index) => {
    if (!dropped.has(index) && dropped.size < over) {
      dropped.add(index)
    }
  })
  return { agents: rows.filter((_, index) => !dropped.has(index)), more: over }
}

/** One row of a card's agents; a gate waiting for a slot says so, and a clock runs only once it has started. */
function cardAgentRow(agent: CardAgent, now: number): NowAgent {
  let { note } = agent
  if (agent.kind === "gate" && agent.state === "queued") {
    note ??= QUEUED_GATE_NOTE
  }
  let clock: string | undefined
  if (agent.state === "running") {
    clock = clockText(now, agent.startedAt ?? agent.at)
  } else if (agentEnded(agent.state) && agent.startedAt !== undefined) {
    clock = clockText(agent.at, agent.startedAt)
  }
  return {
    id: agent.id,
    kind: agent.kind,
    name: oneLine(agent.role, NOW_TITLE_CHARACTERS),
    ...(note !== undefined && { note: oneLine(note, NOW_NOTE_CHARACTERS) }),
    state: agent.state,
    ...(clock !== undefined && { clock }),
  }
}

/** The role names the view looks for on a card. */
const ARCHITECT = "architect"
const REVIEWER = "reviewer"

/** Whether `held` has an architect at work and no reviewer queued or at work: a reviewer comes next. */
function reviewerComesNext(held: readonly CardAgent[]): boolean {
  const working = held.some(
    (agent) => agent.kind === "role" && agent.role === ARCHITECT && agent.state === "running",
  )
  const reviewing = held.some(
    (agent) => agent.role === REVIEWER && (agent.state === "queued" || agent.state === "running"),
  )
  return working && !reviewing
}

/**
 * The agents of a stage card, its gates first, within the card's bound. `next` names what the
 * architect at work on the card produces (`correction`, `repair` or `answer`): with that architect at
 * work and no reviewer queued or at work, the card ends with the faint row of the reviewer that
 * reviews it next. A card with no `next` never has that row.
 */
function stageAgents(
  card: StageCard | undefined,
  now: number,
  next?: string,
): { agents: NowAgent[]; more: number } {
  const held = card?.agents ?? []
  const rows = [
    ...held.filter((agent) => agent.kind === "gate"),
    ...held.filter((agent) => agent.kind !== "gate"),
  ].map((agent) => cardAgentRow(agent, now))
  if (next !== undefined && reviewerComesNext(held)) {
    rows.push({
      id: `next:${REVIEWER}`,
      kind: "role",
      name: REVIEWER,
      note: `reviews the ${next} next`,
      state: "next",
    })
  }
  return boundedAgents(rows)
}

/** What a reader row says: its own words, else what its state and flags mean. */
function readerNote(row: WorkRow): string | undefined {
  if (row.note !== undefined && row.note !== "") {
    return row.note
  }
  if (row.again === true && row.state !== "running") {
    return AGENT_AGAIN_NOTE
  }
  if (row.state === "running" && row.fresh === true) {
    return FRESH_READER_NOTE
  }
  if (row.state === "running" && row.again === true) {
    return AGENT_AGAIN_NOTE
  }
  if (row.state === "running") {
    return READING_NOTE
  }
  if (row.state === "queued") {
    return QUEUED_READER_NOTE
  }
  return undefined
}

/**
 * The name of a reader's row: `item` for the item's own, the sub-item's label and title for a task's
 * (`#129 Invoice table`; a row's name is the key and the title, and the key is the row id's), and
 * the row's own name for a planning role.
 */
function readerName(row: WorkRow): string {
  if (row.id === ITEM_ROW_ID) {
    return ITEM_READER_NAME
  }
  if (!row.id.startsWith(TASK_ROW_PREFIX)) {
    return row.name
  }
  const key = row.id.slice(TASK_ROW_PREFIX.length)
  if (row.name.startsWith(key)) {
    return `${itemLabel(key)}${row.name.slice(key.length)}`
  }
  return row.name
}

/** One reader or planning role of a work card as an agent row. */
function workRowAgent(row: WorkRow, now: number): NowAgent | undefined {
  const { state } = row
  if (state === "left") {
    return undefined
  }
  const note = readerNote(row)
  let clock: string | undefined
  if (row.state === "running" && row.startedAt !== undefined) {
    clock = clockText(now, row.startedAt)
  } else if (row.startedAt !== undefined && row.endedAt !== undefined) {
    clock = clockText(row.endedAt, row.startedAt)
  }
  let tag: "fresh" | "again" | undefined
  if (row.fresh === true) {
    tag = "fresh"
  } else if (row.again === true) {
    tag = "again"
  }
  const name = readerName(row)
  return {
    id: row.id,
    kind: "reader",
    name: oneLine(name, NOW_TITLE_CHARACTERS),
    ...(note !== undefined && { note: oneLine(note, NOW_NOTE_CHARACTERS) }),
    state,
    ...(clock !== undefined && { clock }),
    ...(tag !== undefined && { tag }),
  }
}

/** The rows of a work card, those left out of the work excluded (they are listed as left out). */
function workAgents(rows: readonly WorkRow[], now: number): { agents: NowAgent[]; more: number } {
  return boundedAgents(rows.flatMap((row) => workRowAgent(row, now) ?? []))
}

/**
 * The steps `names` as a track with the one at `index` current, those before it done and those after
 * pending; an index past the last step makes every step done, and one before the first none; `failed`
 * marks the current step failed.
 */
function track(names: readonly string[], index: number, failed = false): NowTrackStep[] {
  return names.map((name, at): NowTrackStep => {
    if (at < index) {
      return { name, state: "done" }
    }
    if (at === index && failed) {
      return { name, state: "failed" }
    }
    if (at === index) {
      return { name, state: "current" }
    }
    return { name, state: "pending" }
  })
}

/** The track a card's gates make, one step each, or none when it knows no gate. */
function gateTrack(card: StageCard | undefined): NowTrackStep[] | undefined {
  const gates = (card?.agents ?? [])
    .filter((agent) => agent.kind === "gate")
    .slice(0, MAX_CARD_AGENTS)
  if (gates.length === 0) {
    return undefined
  }
  return gates.map((gate): NowTrackStep => {
    const name = oneLine(gate.role, NOW_TITLE_CHARACTERS)
    if (gate.state === "done") {
      return { name, state: "done" }
    }
    if (gate.state === "failed") {
      return { name, state: "failed" }
    }
    if (gate.state === "running") {
      return { name, state: "current" }
    }
    return { name, state: "pending" }
  })
}

export { gateTrack, stageAgents, TASK_ROW_PREFIX, track, workAgents }

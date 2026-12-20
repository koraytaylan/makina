/**
 * The cards of work outside a run in the Now view: the reading of a tracker item (a row for the item's
 * reader and one for each sub-item) and a host-driven planning (a row for each role session), built
 * from the work cards a view reads from disk, and the sentence a reading says of how far it has come.
 */
import { countOf } from "./countText.ts"
import { TASK_ROW_PREFIX, workAgents } from "./nowViewAgents.ts"
import { NOW_TITLE_CHARACTERS } from "./nowViewBounds.ts"
import { clockText, dotted, itemLabel, oneLine } from "./nowViewText.ts"
import type { NowCard } from "./nowViewTypes.ts"
import type { WorkRow } from "./workCardShape.ts"
import type { StoredWorkCard } from "./workCards.ts"

/** What a reading says at each of its phases before it counts the sub-items read. */
const READING_PHASE_SENTENCES: Readonly<Record<string, string>> = {
  starting: "starting to read the item",
  "reading-item": "the item's reader is reading it",
  recording: "writing the plan from what the readers found",
  ready: "the plan is written",
}

/** The rows of a reading's sub-items. */
function taskRows(card: StoredWorkCard): WorkRow[] {
  return card.rows.filter((row) => row.id.startsWith(TASK_ROW_PREFIX))
}

/** The sentence under a reading's rail: the sub-items read, reading and left out, or what its phase does. */
function readingSentence(card: StoredWorkCard): string {
  const tasks = taskRows(card)
  if (card.stage !== "reading-parts" || tasks.length === 0) {
    return READING_PHASE_SENTENCES[card.stage] ?? oneLine(card.stage, NOW_TITLE_CHARACTERS)
  }
  const done = tasks.filter((row) => row.state === "done").length
  const reading = tasks.filter((row) => row.state === "running").length
  const left = tasks.filter((row) => row.state === "left").length
  const parts = [`${done} of ${countOf(tasks.length, "sub-item")} read`]
  if (reading > 0) {
    parts.push(`${reading} reading`)
  }
  if (left > 0) {
    parts.push(`${left} left out`)
  }
  if (card.note && tasks.some((row) => row.again)) {
    parts.push(card.note)
  }
  return parts.join(" · ")
}

/** The sub-item a row stands for, as a person says it. */
function rowKey(row: WorkRow): string {
  return itemLabel(row.id.slice(TASK_ROW_PREFIX.length))
}

/** Up to two lines that say a reader was replaced or a sub-item is read again. */
function readingLog(card: StoredWorkCard): string[] {
  return taskRows(card)
    .flatMap((row) => {
      if (row.fresh === true) {
        return [`› ${rowKey(row)}: reply refused, reader replaced`]
      }
      if (row.again === true) {
        return [`› ${rowKey(row)}: waited on a task left out, read again`]
      }
      return []
    })
    .slice(-2)
}

/** The card of a tracker item's reading, while its writer runs. */
function readingCard(card: StoredWorkCard, now: number): NowCard {
  const { agents, more } = workAgents(card.rows, now)
  const running = card.rows.filter((row) => row.state === "running").length
  const item = card.item ?? ""
  return {
    id: card.id,
    tone: "work",
    title: `Reading ${itemLabel(item)}`,
    item,
    clock: clockText(now, card.startedAt),
    stage: "read",
    who: dotted([`${running} of ${countOf(card.rows.length, "reader")} running`, card.model]),
    agents,
    moreAgents: more,
    log: readingLog(card),
    actions: [],
  }
}

/** The card of a host-driven planning, while its writer runs. */
function planningCard(card: StoredWorkCard, now: number): NowCard {
  const { agents, more } = workAgents(card.rows, now)
  const who = dotted([card.note, card.model])
  return {
    id: card.id,
    tone: "work",
    title: "Planning",
    subtitle: oneLine(card.title, NOW_TITLE_CHARACTERS),
    clock: clockText(now, card.startedAt),
    stage: card.stage,
    ...(who !== "" && { who }),
    agents,
    moreAgents: more,
    log: [],
    actions: [],
  }
}

export { planningCard, readingCard, readingSentence }

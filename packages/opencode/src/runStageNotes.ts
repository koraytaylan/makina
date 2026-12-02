/**
 * What the OpenCode run view says from a run's stage record: the note, model and stage clock
 * of a card, the repair's current pass, and the newest stage events. Pure: the view reads the
 * records and draws what these return.
 */
import { formatDuration } from "@makina/core/progress.ts"
import type { StageCard, StageRecord } from "@makina/core/stageRecord.ts"
import { INTEGRATION_CARD, REPAIR_CARD } from "@makina/core/taskStages.ts"

/** The newest stage events the view lists. */
const MAX_RECENT_LINES = 6

/** Stages that end a card; a card there no longer describes work under way. */
const ENDED_STAGES: ReadonlySet<string> = new Set(["done", "failed", "stopped"])

/** The card's note, model and time in its stage, the parts it has; empty for a card that ended. */
function stageDetail(card: StageCard | undefined, now: number): string {
  if (card === undefined || ENDED_STAGES.has(card.stage)) {
    return ""
  }
  const parts = [card.note, card.model, `${formatDuration(now - card.at)} in ${card.stage}`]
  return parts.filter((part) => part !== undefined && part !== "").join(" · ")
}

/** What a run's repair is doing now: its stage with the pass note, model and stage clock. */
function repairDetail(record: StageRecord | undefined, now: number): string {
  const card = record?.cards[REPAIR_CARD]
  const detail = stageDetail(card, now)
  if (card === undefined || detail === "") {
    return ""
  }
  return `${card.stage}: ${detail}`
}

/** The name a recent event's card is listed under. */
function cardName(task: string): string {
  if (task === INTEGRATION_CARD) {
    return "plan gates"
  }
  if (task === REPAIR_CARD) {
    return "repair"
  }
  return task
}

/**
 * The newest stage events of the live runs, newest first, each as how long ago, its card, stage
 * and note; at most {@link MAX_RECENT_LINES}.
 */
function recentStageLines(records: readonly (StageRecord | undefined)[], now: number): string[] {
  return records
    .flatMap((record) => record?.recent ?? [])
    .toSorted((left, right) => right.at - left.at)
    .slice(0, MAX_RECENT_LINES)
    .map((moment) => {
      const note = (moment.note !== undefined && moment.note !== "" && ` — ${moment.note}`) || ""
      return `${formatDuration(now - moment.at)} ago · ${cardName(moment.task)}: ${moment.stage}${note}`
    })
}

export { MAX_RECENT_LINES, recentStageLines, repairDetail, stageDetail }

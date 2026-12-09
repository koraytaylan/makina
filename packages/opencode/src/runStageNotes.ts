/**
 * What the OpenCode run view says of a task from its card in the run's stage record: the note, model
 * and stage clock a detail tab shows under the task's header. Pure.
 */
import { formatDuration } from "@makina/core/progress.ts"
import type { StageCard } from "@makina/core/stageRecord.ts"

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

export { stageDetail }

/**
 * The header of a task's detail tab, read from the card or the row the Now view lists for the task:
 * its mark and color, its title, what stage and round it is in, its cause or note, its totals, and
 * the role agent a press may open. A task the view no longer lists has none. Pure, so the mod can load it.
 */

import type { NowCard, NowRow } from "../../core/src/nowViewTypes.ts"
import { agentKey, type PaneNow } from "./paneNowAssemble.ts"
import { cardColor, dotted, rowGlyph, totalsText } from "./paneNowDraw.ts"

/** The mark a detail's header leads with for a card, which the spinner is not for: it is a still mark. */
const CARD_DETAIL_MARK = "●"

/** What a detail's header shows of its task. */
interface PaneDetailTask {
  readonly plan: string
  readonly task: string
  readonly glyph: string
  readonly color: string
  readonly title: string
  /** The dim line under the title: stage, who and plan. */
  readonly meta: string
  /** The cause of a card, or the note and detail of a row. */
  readonly note?: string
  readonly totals?: string
  readonly agentId?: string
}

/** The task detail of a card. */
function cardDetail(card: NowCard, plan: string, task: string, agentId?: string): PaneDetailTask {
  const spent = totalsText(card.elapsed, card.tokens)
  return {
    plan,
    task,
    glyph: CARD_DETAIL_MARK,
    color: cardColor(card.tone, card.stage),
    title: [card.tag, card.title].filter((part) => part !== undefined).join(" "),
    meta: dotted([card.stage, card.who, plan]),
    ...(card.cause !== undefined && { note: card.cause }),
    ...(spent !== "" && { totals: spent }),
    ...(agentId !== undefined && { agentId }),
  }
}

/** The task detail of a row. */
function rowDetail(row: NowRow, plan: string, task: string): PaneDetailTask {
  const { glyph, color } = rowGlyph(row.mark, 0)
  const note = dotted([row.note, row.detail])
  const totals = dotted([row.clock, row.tokens])
  return {
    plan,
    task,
    glyph,
    color,
    title: [row.tag, row.label].filter((part) => part !== undefined).join(" "),
    meta: dotted([row.ref, plan]),
    ...(note !== "" && { note }),
    ...(totals !== "" && { totals }),
  }
}

/** Whether a card or a row of the view is the task `task` of the plan `plan`. */
function isTask(entry: { plan?: string; task?: string }, plan: string, task: string): boolean {
  return entry.plan === plan && entry.task === task
}

/** Whether a card or a row offers a log action for `task` of `plan`. */
function hasLogAction(
  entry: { actions: readonly { kind: string; plan?: string; task?: string }[] },
  plan: string,
  task: string,
): boolean {
  return entry.actions.some(
    (action) => action.kind === "log" && action.plan === plan && action.task === task,
  )
}

/** The detail of the task `task` of `plan` as the view lists it, a card before a row; undefined when it lists none. */
function detailTaskOf(now: PaneNow, plan: string, task: string): PaneDetailTask | undefined {
  const sections = [...now.view.blocks.flatMap((block) => block.sections), ...now.view.quiet]
  for (const matches of [
    (entry: {
      plan?: string
      task?: string
      actions: readonly { kind: string; plan?: string; task?: string }[]
    }) => isTask(entry, plan, task),
    (entry: {
      plan?: string
      task?: string
      actions: readonly { kind: string; plan?: string; task?: string }[]
    }) => hasLogAction(entry, plan, task),
  ]) {
    for (const section of sections) {
      if (section.kind === "cards") {
        const card = section.cards.find(matches)
        if (card !== undefined) {
          return cardDetail(card, plan, task, now.agents.get(agentKey(plan, task)))
        }
      } else {
        const row = section.rows.find(matches)
        if (row !== undefined) {
          return rowDetail(row, plan, task)
        }
      }
    }
  }
  return undefined
}

export type { PaneDetailTask }
export { detailTaskOf }

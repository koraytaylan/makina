/**
 * The commands behind the buttons of the Now view, as the headless summary lines them: under each
 * block's line the commands its first card and the block itself offer, and each quiet row that offers a
 * command, with its commands under it. A summary repeats its header on every page, so the lines are
 * bounded in count and in length: no summary header outgrows what a page keeps for its plan lines.
 */

import { printableExcerpt } from "../../core/src/excerpt.ts"
import { actionCommand } from "../../core/src/nowAction.ts"
import type { NowAction, NowBlock, NowRow, NowView } from "../../core/src/nowViewTypes.ts"

/** The mark that starts the line of a command. */
const ACTION_LINE_LEAD = "  → "

/** Most command lines a summary's header holds in all, and most quiet rows it lists for theirs. */
const MAX_SUMMARY_ACTION_LINES = 6
const MAX_SUMMARY_QUIET_ROWS = 4

/** Most characters of one command line or one quiet row's line. */
const MAX_ACTION_LINE_CHARACTERS = 100

/** What is left of the header's command lines and quiet rows while its lines are built. */
interface SummaryBudget {
  actionLines: number
  quietRows: number
}

/** A fresh budget for one summary header. */
function summaryBudget(): SummaryBudget {
  return { actionLines: MAX_SUMMARY_ACTION_LINES, quietRows: MAX_SUMMARY_QUIET_ROWS }
}

/** The command lines of `actions`, each once, in order, as many as the budget keeps; an action that runs no command gives none. */
function commandLines(actions: readonly NowAction[], budget: SummaryBudget): string[] {
  const lines = new Set<string>()
  for (const action of actions) {
    const command = actionCommand(action)
    if (command !== undefined) {
      lines.add(
        printableExcerpt(
          `${ACTION_LINE_LEAD}/${command.name} ${command.args}`,
          MAX_ACTION_LINE_CHARACTERS,
        ),
      )
    }
  }
  const kept = [...lines].slice(0, budget.actionLines)
  budget.actionLines -= kept.length
  return kept
}

/** The actions of a block: its first card's, then its own. */
function blockActions(block: NowBlock): NowAction[] {
  const [first] = block.sections
  let card: readonly NowAction[] = []
  if (first?.kind === "cards") {
    card = first.cards[0]?.actions ?? []
  }
  return [...card, ...block.actions]
}

/** The commands a block offers, as the lines that follow its own line. */
function blockCommandLines(block: NowBlock, budget: SummaryBudget): string[] {
  return commandLines(blockActions(block), budget)
}

/** One quiet row's line: its label and note, then the commands it offers, or none when it offers none or the budget is spent. */
function rowLines(row: NowRow, budget: SummaryBudget): string[] {
  if (budget.quietRows === 0 || budget.actionLines === 0) {
    return []
  }
  const commands = commandLines(row.actions, budget)
  if (commands.length === 0) {
    return []
  }
  budget.quietRows -= 1
  const named = [row.label, row.note].filter((part) => part !== undefined && part !== "")
  return [printableExcerpt(named.join(" · "), MAX_ACTION_LINE_CHARACTERS), ...commands]
}

/** The lines of the quiet rows of `view` that offer a command, each followed by its commands. */
function quietCommandLines(view: NowView, budget: SummaryBudget): string[] {
  return view.quiet.flatMap((section) => {
    if (section.kind !== "rows") {
      return []
    }
    return section.rows.flatMap((row) => rowLines(row, budget))
  })
}

export {
  blockCommandLines,
  MAX_ACTION_LINE_CHARACTERS,
  MAX_SUMMARY_ACTION_LINES,
  MAX_SUMMARY_QUIET_ROWS,
  quietCommandLines,
  type SummaryBudget,
  summaryBudget,
}

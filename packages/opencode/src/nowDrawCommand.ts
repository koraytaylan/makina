/**
 * What the run panel draws of an action of the Now view: one line, `▸ <label>  <command>`, the label in
 * the accent color (bold when the action is primary) and the command a press runs dim after it (or just
 * `▸ <label>` for a panel-local action such as opening a log). A press on the line runs it
 * (`./tuiNowActions.ts`). `plans` opens the dashboard, so its command is `/makina`, and an action
 * that lacks what it needs draws nothing.
 */

import { SUMMARY_COMMAND_NAME } from "@makina/core/commandText.ts"
import { actionCommand } from "@makina/core/nowAction.ts"
import type { NowAction } from "@makina/core/nowViewTypes.ts"
import { type DrawLine, drawLine, piece } from "./nowDrawText.ts"

/** The mark that leads an action's line. */
const ACTION_MARK = "▸ "

/** Between an action's label and its command. */
const LABEL_GAP = "  "

/** The command a press on `action` stands for, as a person types it, or undefined when it stands for none. */
function typedCommand(action: NowAction): string | undefined {
  if (action.kind === "plans") {
    return `/${SUMMARY_COMMAND_NAME}`
  }
  const command = actionCommand(action)
  if (command === undefined) {
    return undefined
  }
  return `/${command.name} ${command.args}`.trim()
}

/** The line of `action` led by `indent` and cut to `width` columns, or undefined when it draws none. */
function actionLine(action: NowAction, width: number, indent: string): DrawLine | undefined {
  if (action.kind === "log") {
    if (action.plan === undefined || action.task === undefined) {
      return undefined
    }
    return drawLine(width, [
      piece(`${indent}${ACTION_MARK}`, "accent"),
      piece(action.label, "accent", { bold: action.primary }),
    ])
  }
  const command = typedCommand(action)
  if (command === undefined) {
    return undefined
  }
  return drawLine(width, [
    piece(`${indent}${ACTION_MARK}`, "accent"),
    piece(action.label, "accent", { bold: action.primary }),
    piece(LABEL_GAP, "text"),
    piece(command, "muted", { dim: true }),
  ])
}

/** An action with the line that draws it. */
interface DrawnAction {
  readonly action: NowAction
  readonly line: DrawLine
}

/** The lines of `actions`, in order, each with its action; an action that draws none is left out. */
function actionLines(actions: readonly NowAction[], width: number, indent: string): DrawnAction[] {
  return actions.flatMap((action) => {
    const line = actionLine(action, width, indent)
    if (line === undefined) {
      return []
    }
    return [{ action, line }]
  })
}

export type { DrawnAction }
export { actionLine, actionLines }

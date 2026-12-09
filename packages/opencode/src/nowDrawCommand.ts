/**
 * What the run panel shows of an action of the Now view. The panel has no buttons for plans, so an
 * action is drawn as what a person types, dim, under the card or row that offers it: `/makina-approve
 * <target>`, `/makina-implement <plan>`, the dashboard's retry key, or the dashboard command. A `log` is
 * a press on the card and a `stop` is named by the view's hint, so neither is drawn.
 */

import type { NowAction } from "@makina/core/nowViewTypes.ts"
import { type DrawLine, drawLine, piece } from "./nowDrawText.ts"

/** The command a person types to approve a plan, to run or resume one, and to open the dashboard. */
const APPROVE_COMMAND = "/makina-approve"
const IMPLEMENT_COMMAND = "/makina-implement"
const DASHBOARD_COMMAND = "/makina"

/** What a person does to retry a failed task: select it in the dashboard and press its key. */
const RETRY_KEY = "t"

/** The words a person types or presses for `action`, or undefined for an action the panel does not draw. */
function commandText(action: NowAction): string | undefined {
  switch (action.kind) {
    case "approve":
      return `${APPROVE_COMMAND} ${action.target ?? action.plan ?? ""}`.trim()
    case "start":
    case "resume":
      return `${IMPLEMENT_COMMAND} ${action.plan ?? ""}`.trim()
    case "retry":
      return `${action.label}: ${DASHBOARD_COMMAND}, select it, press ${RETRY_KEY}`
    case "plans":
      return `${action.label}: ${DASHBOARD_COMMAND}`
    default:
      return undefined
  }
}

/** The dim lines of the commands of `actions`, each led by `indent` and cut to `width` columns. */
function commandLines(actions: readonly NowAction[], width: number, indent = ""): DrawLine[] {
  return actions.flatMap((action) => {
    const text = commandText(action)
    if (text === undefined) {
      return []
    }
    return [drawLine(width, [piece(`${indent}${text}`, "muted", { dim: true })])]
  })
}

export { commandLines, commandText }

/**
 * The mod's own requests, which no slash command reaches: the dashboard pane's encoded model, a page
 * of its Now fragments or of its plan rows or of a task's full log or of a plan's documents, the progress
 * band's reading for the session, the settings panel's model, or an answer to or dismissal of the
 * planning questions. Only these exact request forms
 * are served; any other text is refused.
 */

import { excerpt } from "@makina/core/excerpt.ts"
import { BAND_REQUEST_ARGUMENT } from "./bandModel.ts"
import { MAX_COMMAND_TEXT_CHARS } from "./bridgeProtocol.ts"
import { CommandRefusal } from "./commandRefusal.ts"
import type { CommandContext } from "./commandSupport.ts"
import { dashboardPaneReply } from "./dashboardPane.ts"
import { LEGACY_PANE_REQUEST_ARGUMENT, PANE_REQUEST_ARGUMENT } from "./paneModel.ts"
import { paneNowReply } from "./paneNow.ts"
import { panePlanDocPageReply } from "./panePlanDoc.ts"
import { panePlansReply } from "./panePlans.ts"
import { paneLogPageReply } from "./paneTaskLog.ts"
import { planQuestionReply } from "./planQuestions.ts"
import { progressBandReply } from "./progressBand.ts"
import { settingsPaneReply } from "./settingsCommands.ts"
import { SETTINGS_REQUEST_ARGUMENT } from "./settingsPane.ts"

/** A mod request's answer: the engine's own pane, band, settings or planning reply, or a page of a task's log or a plan's documents. */
async function runModRequest(args: string, context: CommandContext): Promise<string> {
  if (args === PANE_REQUEST_ARGUMENT || args === LEGACY_PANE_REQUEST_ARGUMENT) {
    return await dashboardPaneReply(context, args === PANE_REQUEST_ARGUMENT)
  }
  if (args === BAND_REQUEST_ARGUMENT) {
    return await progressBandReply(context.projectDir)
  }
  if (args === SETTINGS_REQUEST_ARGUMENT) {
    return settingsPaneReply(context)
  }
  const answered =
    paneNowReply(args) ??
    panePlansReply(args) ??
    planQuestionReply(args) ??
    (await paneLogPageReply(args, context.projectDir)) ??
    (await panePlanDocPageReply(args, context.projectDir))
  if (answered !== undefined) {
    return answered
  }
  throw new CommandRefusal(
    "invalid-arguments",
    `unexpected mod request "${excerpt(args, MAX_COMMAND_TEXT_CHARS)}"`,
  )
}

export { runModRequest }

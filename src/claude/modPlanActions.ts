/**
 * A press on a dashboard pane plan row's button. The press confirms first, then runs exactly what
 * the typed /makina-implement <plan> or /makina-stop-plan <plan> runs, with the same refusals, shows
 * the outcome as a toast and on the transcript, since a press has no command output row, and reads
 * the pane again. Only the main chat runs a press.
 */

import { IMPLEMENT_COMMAND_NAME, STOP_PLAN_COMMAND_TEXT } from "../commandText.ts"
import { reloadSafeRegistry } from "../hostRegistry.ts"
import { ignoreRejection } from "../noop.ts"
import {
  askStep,
  CANCEL_LABEL,
  cancelledReply,
  RESUME_CONFIRM_LABEL,
  START_CONFIRM_LABEL,
  STOP_PLAN_CONFIRM_LABEL,
} from "./commandConfirm.ts"
import { whileCommandRuns } from "./modBridge.ts"
import { postFactsBeforeCommand } from "./modFacts.ts"
import { refreshDashboardPane } from "./modPaneRead.ts"
import { isMainChatSession, logTranscript, runCommandInEngine, toastText } from "./modSupport.ts"
import type { ModHookContext } from "./modTypes.js"
import type { PanePlan, PanePlanAction } from "./panePlanModel.ts"

/** Registry name of the plans whose press is in flight, kept across a plugin reload. */
const PLAN_PRESSES_REGISTRY_NAME = "claudePanePlanPresses"

/** What one plan action runs: its command, the question that confirms it and the label that does. */
interface PlanActionStep {
  readonly command: string
  readonly question: (slug: string) => string
  readonly confirmLabel: string
}

/** Each plan action's command and dialog. */
const PLAN_ACTION_STEPS: Readonly<Record<PanePlanAction, PlanActionStep>> = {
  start: {
    command: IMPLEMENT_COMMAND_NAME,
    question: (slug) => `Start implementing ${slug}?`,
    confirmLabel: START_CONFIRM_LABEL,
  },
  resume: {
    command: IMPLEMENT_COMMAND_NAME,
    question: (slug) => `Resume implementing ${slug}?`,
    confirmLabel: RESUME_CONFIRM_LABEL,
  },
  stop: {
    command: STOP_PLAN_COMMAND_TEXT.name,
    question: (slug) => `Stop ${slug}? Active work is interrupted and landed work is preserved.`,
    confirmLabel: STOP_PLAN_CONFIRM_LABEL,
  },
}

/** The slugs of the plans whose press is in flight, from the press until the pane was read again. */
function pressedPlans(): Set<string> {
  return reloadSafeRegistry(PLAN_PRESSES_REGISTRY_NAME, () => new Set<string>())
}

/**
 * Confirms `action` for the plan and runs its command on a confirm; anything else runs nothing and
 * says so. A run is counted as a command run, so a summary that arrives meanwhile waits for it.
 */
async function runPlanAction(
  $: ModHookContext,
  slug: string,
  action: PanePlanAction,
): Promise<void> {
  const { command, question, confirmLabel } = PLAN_ACTION_STEPS[action]
  const answer = await askStep($, question(slug), [confirmLabel, CANCEL_LABEL])
  if (answer !== confirmLabel) {
    cancelledReply($, command)
    return
  }
  await whileCommandRuns($, async () => {
    await postFactsBeforeCommand($)
    const outcome = await runCommandInEngine($, command, slug)
    $.ui.toast(toastText(outcome.text))
    logTranscript($, outcome.text)
  })
  await refreshDashboardPane($)
  $.ui.invalidate("ui.render")
}

/**
 * Runs a press on a plan row's button. A press of a plan whose earlier press is still in flight, a
 * row with no action and a press outside the main chat run nothing. The plan stays pressed until the
 * pane was read again, so a second press cannot repeat an action the pane does not show yet.
 */
async function pressPlanAction($: ModHookContext, plan: PanePlan): Promise<void> {
  const { slug, action } = plan
  const pressed = pressedPlans()
  if (action === undefined || pressed.has(slug)) {
    return
  }
  pressed.add(slug)
  try {
    if (await isMainChatSession($)) {
      await runPlanAction($, slug, action)
    }
  } finally {
    pressed.delete(slug)
  }
}

/** Answers the person's press on a plan row's button; nothing a press does escapes its handler. */
function openPlanAction($: ModHookContext, plan: PanePlan): void {
  ignoreRejection(pressPlanAction($, plan))
}

export { openPlanAction }

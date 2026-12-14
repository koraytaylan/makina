/**
 * A press on a dashboard pane button: a plan row's, or an action of the Now tab (approve, start,
 * resume, check, take up, review, stop, retry, open a log, open a plan's documents or the plans). A
 * press that runs a command asks the confirmation the core defines for its action (`actionSteps`),
 * then runs exactly what the typed command runs, with the same refusals, shows the outcome as a toast
 * and on the transcript, since a press has no command output row, and reads the pane again. A plan
 * row's button is the equivalent action of the Now view, so there is one table. Only the main chat
 * runs a press. A press whose earlier one is still in flight says so and runs nothing. A blocked
 * plan's press runs nothing and shows why its dependencies block it.
 */

import { APPROVE_COMMAND_NAME, CONFIRM_FLAG } from "../../core/src/commandText.ts"
import { reloadSafeRegistry } from "../../core/src/hostRegistry.ts"
import { ignoreRejection } from "../../core/src/noop.ts"
import { type ActionChoice, type ActionSteps, actionSteps } from "../../core/src/nowAction.ts"
import type { NowAction } from "../../core/src/nowViewTypes.ts"
import { askStep, cancelledReply } from "./commandConfirm.ts"
import { ensureMainAttached } from "./modAttach.ts"
import { whileCommandRuns } from "./modDelivery.ts"
import { postFactsBeforeCommand } from "./modFacts.ts"
import { openPlanDetailPress, openTaskDetailPress, selectTabPress } from "./modPane.ts"
import { refreshDashboardPane } from "./modPaneRead.ts"
import { isMainChatSession, logTranscript, runCommandInEngine, toastText } from "./modSupport.ts"
import type { ModHookContext } from "./modTypes.js"
import { PANE_PLANS_TAB } from "./paneDetailView.tsx"
import { PLAN_ACTION_LABELS } from "./panePlanDraw.ts"
import type { PanePlan } from "./panePlanModel.ts"

/** Registry name of the actions whose press is in flight, kept across a plugin reload. */
const ACTION_PRESSES_REGISTRY_NAME = "claudePaneActionPresses"

/** Separates the names of an action's in-flight key; no name holds it. */
const PRESS_KEY_SEPARATOR = "\u0000"

/** Shows the outcome of a press as a toast and on the transcript. */
function showOutcome($: ModHookContext, text: string): void {
  $.ui.toast(toastText(text))
  logTranscript($, text)
}

/** What an action that runs a command is told when its earlier press is still in flight. */
function stillRunningText(action: NowAction): string {
  return `${action.label} is still running; the pane updates when it is done.`
}

/** The in-flight key of an action: its kind and every name it carries. */
function pressKey(action: NowAction): string {
  const { kind, plan = "", task = "", target = "", item = "" } = action
  return [kind, plan, task, target, item].join(PRESS_KEY_SEPARATOR)
}

/**
 * The argument text a choice runs with. The approval is confirmed by the dialog, so it runs with the
 * confirm flag after everything else; `--start` is part of the choice's own arguments and stays before
 * it, since the approval reads `--start` only as the last word of what remains once the flag is removed.
 */
function choiceArguments(choice: ActionChoice): string {
  if (choice.name === APPROVE_COMMAND_NAME) {
    return `${choice.args} ${CONFIRM_FLAG}`
  }
  return choice.args
}

/**
 * Asks the action's confirmation and runs the command of the choice picked; any other answer runs
 * nothing and says so. A run is counted as a command run, so a summary that arrives meanwhile waits for it.
 */
async function runConfirmedAction(
  $: ModHookContext,
  action: NowAction,
  steps: ActionSteps,
): Promise<void> {
  const { question, choices, cancel } = steps
  const answer = await askStep($, question, [...choices.map((choice) => choice.label), cancel])
  const picked = choices.find((choice) => choice.label === answer)
  if (picked === undefined) {
    cancelledReply($, choices[0]?.name ?? action.kind)
    return
  }
  await whileCommandRuns($, async () => {
    await postFactsBeforeCommand($)
    showOutcome($, (await runCommandInEngine($, picked.name, choiceArguments(picked))).text)
  })
  await refreshDashboardPane($)
  $.ui.invalidate("ui.render")
}

/**
 * Runs the press of an action that runs a command, once at a time per action: a press whose earlier one
 * is still in flight says so and runs nothing, and a press outside the main chat runs nothing. The key
 * stays pressed until the pane was read again, so a second press cannot repeat what the pane does not
 * show yet.
 */
async function pressCommandAction(
  $: ModHookContext,
  action: NowAction,
  steps: ActionSteps,
): Promise<void> {
  const pressed = reloadSafeRegistry(ACTION_PRESSES_REGISTRY_NAME, () => new Set<string>())
  const key = pressKey(action)
  if (pressed.has(key)) {
    $.ui.toast(toastText(stillRunningText(action)))
    return
  }
  pressed.add(key)
  try {
    if (await isMainChatSession($)) {
      await runConfirmedAction($, action, steps)
    }
  } finally {
    pressed.delete(key)
  }
}

/**
 * Runs a press on an action of the Now tab. An action that lacks what its command needs (a target, a
 * plan, a task, an item) runs nothing, since a missing name would make the command act on more than was
 * shown. Opening the plans lists them, or opens one plan's documents when the action names the plan.
 */
async function pressNowAction($: ModHookContext, action: NowAction): Promise<void> {
  ensureMainAttached($)
  const { kind, plan, task } = action
  if (kind === "plans") {
    if (plan === undefined) {
      selectTabPress($, PANE_PLANS_TAB)
    } else {
      openPlanDetailPress($, plan)
    }
    return
  }
  if (kind === "log") {
    if (plan !== undefined && task !== undefined) {
      openTaskDetailPress($, { plan, task })
    }
    return
  }
  const steps = actionSteps(action)
  if (steps !== undefined) {
    await pressCommandAction($, action, steps)
  }
}

/**
 * Runs a press on a plan row's button as the action of the Now view it stands for: a blocked plan's
 * shows why and runs nothing, and a row with no action runs nothing.
 */
async function pressPlanAction($: ModHookContext, plan: PanePlan): Promise<void> {
  const { slug, action, blocked } = plan
  if (action === "blocked") {
    if (blocked !== undefined) {
      showOutcome($, blocked)
    }
    return
  }
  if (action === undefined) {
    return
  }
  await pressNowAction($, {
    kind: action,
    label: PLAN_ACTION_LABELS[action],
    primary: false,
    plan: slug,
  })
}

/** Answers the person's press on a plan row's button; nothing a press does escapes its handler. */
function openPlanAction($: ModHookContext, plan: PanePlan): void {
  ignoreRejection(pressPlanAction($, plan))
}

/** Answers the person's press on an action of the Now tab; nothing a press does escapes its handler. */
function openNowAction($: ModHookContext, action: NowAction): void {
  ignoreRejection(pressNowAction($, action))
}

export { openNowAction, openPlanAction }

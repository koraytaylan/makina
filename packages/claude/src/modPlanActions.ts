/**
 * A press on a dashboard pane button: a plan row's, or an action of the Now tab (approve, start,
 * resume, stop, retry, open a log, open the plans). A press that runs a command confirms first, then
 * runs exactly what the typed /makina-approve <plan>, /makina-implement <plan>, /makina-stop-plan
 * <plan> or /makina-retry-task <plan> <task> runs, with the same refusals, shows the outcome as a toast
 * and on the transcript, since a press has no command output row, and reads the pane again. Only the
 * main chat runs a press. A blocked plan's press runs nothing and shows why its dependencies block it
 * the same way.
 */

import {
  APPROVE_COMMAND_NAME,
  CONFIRM_FLAG,
  IMPLEMENT_COMMAND_NAME,
  RETRY_TASK_COMMAND_NAME,
  STOP_PLAN_COMMAND_TEXT,
} from "../../core/src/commandText.ts"
import { reloadSafeRegistry } from "../../core/src/hostRegistry.ts"
import { ignoreRejection } from "../../core/src/noop.ts"
import {
  APPROVE_CONFIRM_LABEL,
  approveQuestion,
  CANCEL_LABEL,
  RESUME_CONFIRM_LABEL,
  RETRY_CONFIRM_LABEL,
  START_CONFIRM_LABEL,
  STOP_PLAN_CONFIRM_LABEL,
} from "../../core/src/nowAction.ts"
import type { NowAction } from "../../core/src/nowViewTypes.ts"
import { askStep, cancelledReply } from "./commandConfirm.ts"
import { postFactsBeforeCommand } from "./modFacts.ts"
import { openTaskDetailPress, selectTabPress } from "./modPane.ts"
import { refreshDashboardPane } from "./modPaneRead.ts"
import { isMainChatSession, logTranscript, runCommandInEngine, toastText } from "./modSupport.ts"
import type { ModHookContext } from "./modTypes.js"
import { PANE_PLANS_TAB } from "./paneDetailView.tsx"
import type { PanePlan, PanePlanAction } from "./panePlanModel.ts"

/** Registry name of the plans whose press is in flight, kept across a plugin reload. */
const PLAN_PRESSES_REGISTRY_NAME = "claudePanePlanPresses"

/** Registry name of the failed tasks whose retry press is in flight, kept across a plugin reload. */
const TASK_RETRY_PRESSES_REGISTRY_NAME = "claudePaneTaskRetryPresses"

/** What one plan action runs: its command, the question that confirms it and the label that does. */
interface PlanActionStep {
  readonly command: string
  readonly question: (slug: string) => string
  readonly confirmLabel: string
}

/** Each plan action's command and dialog; a blocked plan's press runs no command. */
const PLAN_ACTION_STEPS: Readonly<Record<Exclude<PanePlanAction, "blocked">, PlanActionStep>> = {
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

/** One confirmed press: the question and label that confirm it, and the command it runs with its arguments. */
interface PressStep {
  readonly question: string
  readonly confirmLabel: string
  readonly command: string
  readonly args: string
}

/** Shows the outcome of a press as a toast and on the transcript. */
function showOutcome($: ModHookContext, text: string): void {
  $.ui.toast(toastText(text))
  logTranscript($, text)
}

/**
 * Confirms the press and runs its command on a confirm; anything else runs nothing and says so. A run
 * is counted as a command run, so a summary that arrives meanwhile waits for it.
 */
async function runConfirmedPress($: ModHookContext, step: PressStep): Promise<void> {
  const { question, confirmLabel, command, args } = step
  const answer = await askStep($, question, [confirmLabel, CANCEL_LABEL])
  if (answer !== confirmLabel) {
    cancelledReply($, command)
    return
  }
  await postFactsBeforeCommand($)
  showOutcome($, (await runCommandInEngine($, command, args)).text)
  await refreshDashboardPane($)
  $.ui.invalidate("ui.render")
}

/**
 * Runs a press once at a time per `key` of the in-flight registry named `registry`: a press whose
 * earlier one is still in flight and a press outside the main chat run nothing. The key stays pressed
 * until the pane was read again, so a second press cannot repeat what the pane does not show yet.
 */
async function pressOnce(
  $: ModHookContext,
  registry: string,
  key: string,
  step: PressStep,
): Promise<void> {
  const pressed = reloadSafeRegistry(registry, () => new Set<string>())
  if (pressed.has(key)) {
    return
  }
  pressed.add(key)
  try {
    if (await isMainChatSession($)) {
      await runConfirmedPress($, step)
    }
  } finally {
    pressed.delete(key)
  }
}

/**
 * Runs a press on a plan row's button: a blocked plan's shows why and runs nothing, and a row with no
 * action runs nothing.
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
  await pressPlanStep($, action, slug)
}

/** Runs a press on a retry button; a task that names no plan to retry runs nothing. */
async function pressTaskRetry($: ModHookContext, plan: string, task: string): Promise<void> {
  await pressOnce($, TASK_RETRY_PRESSES_REGISTRY_NAME, `${plan}\u0000${task}`, {
    question: `Retry task ${task} of ${plan} with a fresh budget?`,
    confirmLabel: RETRY_CONFIRM_LABEL,
    command: RETRY_TASK_COMMAND_NAME,
    args: `${plan} ${task}`,
  })
}

/** Runs a press on an approval button: the approval of its planning branch, confirmed, with no target run nothing. */
async function pressApprove($: ModHookContext, target: string): Promise<void> {
  await pressOnce($, PLAN_PRESSES_REGISTRY_NAME, `approve\u0000${target}`, {
    question: approveQuestion(target),
    confirmLabel: APPROVE_CONFIRM_LABEL,
    command: APPROVE_COMMAND_NAME,
    args: `${target} ${CONFIRM_FLAG}`,
  })
}

/** Runs a press on a start, resume or stop button of a plan named by its slug. */
async function pressPlanStep(
  $: ModHookContext,
  kind: keyof typeof PLAN_ACTION_STEPS,
  slug: string,
): Promise<void> {
  const { command, question, confirmLabel } = PLAN_ACTION_STEPS[kind]
  await pressOnce($, PLAN_PRESSES_REGISTRY_NAME, slug, {
    question: question(slug),
    confirmLabel,
    command,
    args: slug,
  })
}

/**
 * Runs a press on an action of the Now tab. An action that lacks what its command needs (a target, a
 * plan, a task) runs nothing, since a missing name would make the command act on more than was shown.
 */
async function pressNowAction($: ModHookContext, action: NowAction): Promise<void> {
  const { kind, plan, task, target } = action
  if (kind === "plans") {
    selectTabPress($, PANE_PLANS_TAB)
  } else if (kind === "log" && plan !== undefined && task !== undefined) {
    openTaskDetailPress($, { plan, task })
  } else if (kind === "approve" && target !== undefined) {
    await pressApprove($, target)
  } else if (kind === "retry" && plan !== undefined && task !== undefined) {
    await pressTaskRetry($, plan, task)
  } else if ((kind === "start" || kind === "resume" || kind === "stop") && plan !== undefined) {
    await pressPlanStep($, kind, plan)
  }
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

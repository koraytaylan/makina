/**
 * The dialogs a second-host command asks before it runs. The destructive commands, /makina-stop,
 * /makina-model-reset and /makina-approve, confirm: in an interactive session a run without --yes
 * asks first, confirming the dialog runs the command with --yes, and anything else (a cancel, a
 * dismissal or typed text) runs nothing. A non-interactive session has no dialog, so the command
 * keeps requiring --yes itself. A bare /makina-implement with several plans waiting asks which one
 * to start, a dashboard pane plan button confirms its start, resume or stop, and a failed task's button
 * confirms its retry. The module imports
 * only local modules and no package, so the mod can load it inside Claude's loader.
 */

import {
  APPROVE_COMMAND_NAME,
  CONFIRM_FLAG,
  IMPLEMENT_COMMAND_NAME,
  MODEL_RESET_COMMAND_NAME,
  RESET_SCOPE_TEXT,
  STOP_COMMAND_NAME,
  STOP_SCOPE_TEXT,
} from "../commandText.ts"
import { commandLabel, parseConfirmation } from "./commandCatalog.ts"
import { toastText } from "./modSupport.ts"
import type { ModHookContext } from "./modTypes.js"
import { PANE_TITLE } from "./paneModel.ts"

/** Most labels one dialog offers: the dialog takes two to four options. */
const DIALOG_OPTION_LIMIT = 4

/**
 * Asks one dialog, headed by the plugin's display name. The dialog rejects when the person dismisses it; it opens only in an interactive
 * session, so a rejection is taken as that cancellation and undefined is returned.
 */
async function askStep(
  $: ModHookContext,
  question: string,
  labels: readonly string[],
): Promise<string | undefined> {
  try {
    return await $.ui.ask(question, {
      header: PANE_TITLE,
      options: [...new Set(labels)].slice(0, DIALOG_OPTION_LIMIT),
    })
  } catch {
    return undefined
  }
}

/**
 * One destructive command's dialog: its question for the argument text it would run with, the label
 * that confirms it, and whether it takes a target (a command without one runs bare text only, so its
 * extra text passes through to the engine's refusal).
 */
interface Confirmation {
  readonly question: (target: string) => string
  readonly confirmLabel: string
  readonly targeted: boolean
}

/** The label of the dialog's other choice; it, a dismissal or any typed text runs nothing. */
const CANCEL_LABEL = "Cancel"

/**
 * The confirm labels. The host's ask answers with the pick or with typed text alike, so a label a
 * person might type would confirm by typing. Each label ends in a check mark, which the person does
 * not type and the host returns unchanged (it turns a no-break space into a plain space, so spacing
 * cannot mark a pick), so only the pick of its option confirms; a typed "Stop runs" or "Reset" runs
 * nothing.
 */
const STOP_CONFIRM_LABEL = "Stop runs \u2713"
const RESET_CONFIRM_LABEL = "Reset models \u2713"
const APPROVE_CONFIRM_LABEL = "Approve it \u2713"
const START_CONFIRM_LABEL = "Start it \u2713"
const RESUME_CONFIRM_LABEL = "Resume it \u2713"
const STOP_PLAN_CONFIRM_LABEL = "Stop it \u2713"
const RETRY_CONFIRM_LABEL = "Retry it \u2713"

/** The dialogs, keyed by the destructive command each one guards. */
const CONFIRMATIONS: ReadonlyMap<string, Confirmation> = new Map<string, Confirmation>([
  [
    STOP_COMMAND_NAME,
    {
      question: () => `Stop ${STOP_SCOPE_TEXT}?`,
      confirmLabel: STOP_CONFIRM_LABEL,
      targeted: false,
    },
  ],
  [
    MODEL_RESET_COMMAND_NAME,
    {
      question: () => `Remove ${RESET_SCOPE_TEXT} so all roles inherit the main chat model?`,
      confirmLabel: RESET_CONFIRM_LABEL,
      targeted: false,
    },
  ],
  [
    APPROVE_COMMAND_NAME,
    {
      question: (target) =>
        `Approve ${target || "the only pending planning batch"} and squash-merge it into the configured base branch?`,
      confirmLabel: APPROVE_CONFIRM_LABEL,
      targeted: true,
    },
  ],
])

/**
 * The argument text a destructive command runs with, or undefined when the person cancelled. Only a
 * run without --yes in an interactive session asks, and only a targeted command asks over typed text;
 * a typed --yes, an untargeted command's extra text (refused by the engine) and any other command
 * pass through unchanged. A confirmed targeted run keeps its target before the --yes.
 */
async function confirmedArguments(
  $: ModHookContext,
  name: string,
  args: string,
  interactive: boolean,
): Promise<string | undefined> {
  const confirmation = CONFIRMATIONS.get(name)
  if (confirmation === undefined || !interactive) {
    return args
  }
  const { confirmed, rest } = parseConfirmation(args)
  if (confirmed || (rest !== "" && !confirmation.targeted)) {
    return args
  }
  const answer = await askStep($, confirmation.question(rest), [
    confirmation.confirmLabel,
    CANCEL_LABEL,
  ])
  if (answer === confirmation.confirmLabel) {
    return `${rest} ${CONFIRM_FLAG}`.trimStart()
  }
  return undefined
}

/** The reply of a command the person cancelled at its dialog, which runs nothing, shown as a toast too. */
function cancelledReply($: ModHookContext, name: string): string {
  const text = `${commandLabel(name)} cancelled; nothing changed.`
  $.ui.toast(toastText(text))
  return text
}

/**
 * Asks which plan waiting to be implemented a bare /makina-implement starts. The first four by plan
 * number are offered, and with more the question names the typed command that starts any other.
 * Undefined when the person dismissed the dialog or typed text that is not an offered plan, so
 * nothing runs.
 */
async function chosenPlan(
  $: ModHookContext,
  candidates: readonly string[],
): Promise<string | undefined> {
  const offered = candidates.slice(0, DIALOG_OPTION_LIMIT)
  let question = `Which approved plan should ${PANE_TITLE} implement?`
  if (candidates.length > offered.length) {
    question = `${question} The first ${offered.length} of ${candidates.length} by plan number are listed; /${IMPLEMENT_COMMAND_NAME} <number> starts any other.`
  }
  const answer = await askStep($, question, offered)
  return offered.find((plan) => plan === answer)
}

export {
  APPROVE_CONFIRM_LABEL,
  askStep,
  CANCEL_LABEL,
  cancelledReply,
  chosenPlan,
  confirmedArguments,
  DIALOG_OPTION_LIMIT,
  RESET_CONFIRM_LABEL,
  RESUME_CONFIRM_LABEL,
  RETRY_CONFIRM_LABEL,
  START_CONFIRM_LABEL,
  STOP_CONFIRM_LABEL,
  STOP_PLAN_CONFIRM_LABEL,
}

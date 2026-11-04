/**
 * The confirmation dialog of the second host's destructive commands, /makina-stop and
 * /makina-model-reset. In an interactive session a bare run asks first: confirming the dialog runs
 * the command with --yes, and anything else (a cancel, a dismissal or typed text) runs nothing. A
 * non-interactive session has no dialog, so the command keeps requiring --yes itself. The module
 * imports only pure modules, so the mod can load it inside Claude's loader.
 */

import {
  CONFIRM_FLAG,
  MODEL_RESET_COMMAND_NAME,
  RESET_SCOPE_TEXT,
  STOP_COMMAND_NAME,
  STOP_SCOPE_TEXT,
} from "../commandText.ts"
import { parseConfirmation } from "./commandCatalog.ts"
import type { ModHookContext } from "./modTypes.js"
import { askStep } from "./settingsPicker.ts"

/** One destructive command's dialog: its question and the label that confirms it. */
interface Confirmation {
  readonly question: string
  readonly confirmLabel: string
}

/** The label of the dialog's other choice; it, a dismissal or any typed text runs nothing. */
const CANCEL_LABEL = "Cancel"

/**
 * The confirm labels. The host's ask answers with the pick or with typed text alike, so a label a
 * person might type would confirm by typing. Each label joins its two words with a no-break space,
 * which the person does not type, so only the pick of its option confirms; a typed "Stop" or "Reset"
 * runs nothing.
 */
const STOP_CONFIRM_LABEL = "Stop\u00a0runs"
const RESET_CONFIRM_LABEL = "Reset\u00a0models"

/** The dialogs, keyed by the destructive command each one guards. */
const CONFIRMATIONS: ReadonlyMap<string, Confirmation> = new Map([
  [
    STOP_COMMAND_NAME,
    {
      question: `Stop ${STOP_SCOPE_TEXT}?`,
      confirmLabel: STOP_CONFIRM_LABEL,
    },
  ],
  [
    MODEL_RESET_COMMAND_NAME,
    {
      question: `Remove ${RESET_SCOPE_TEXT} so all roles inherit the main chat model?`,
      confirmLabel: RESET_CONFIRM_LABEL,
    },
  ],
])

/**
 * The argument text a destructive command runs with, or undefined when the person cancelled. Only a
 * bare run in an interactive session asks; a typed --yes, extra text (refused by the engine) and any
 * other command pass through unchanged.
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
  if (confirmed || rest !== "") {
    return args
  }
  const answer = await askStep($, confirmation.question, [confirmation.confirmLabel, CANCEL_LABEL])
  if (answer === confirmation.confirmLabel) {
    return CONFIRM_FLAG
  }
  return undefined
}

export { CANCEL_LABEL, confirmedArguments, RESET_CONFIRM_LABEL, STOP_CONFIRM_LABEL }

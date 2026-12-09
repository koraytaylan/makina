import {
  APPROVE_COMMAND_NAME,
  BASE_BRANCH_CONFIG_KEY,
  IMPLEMENT_COMMAND_NAME,
  STOP_COMMAND_NAME,
} from "./commandText.ts"
import { APPROVE_START_FLAG } from "./nowAction.ts"

/** Explicit selection prefix for publishing a legacy external draft instead of a planning branch. */
const LEGACY_APPROVAL_PREFIX = "legacy/"

/**
 * The approval landing every host states: the exact independently reviewed batch lands in the
 * configured base branch. Each caller adds the guarantees and terminal punctuation it states.
 */
const APPROVAL_LANDING = `the exact independently reviewed batch into configured ${BASE_BRANCH_CONFIG_KEY}`

/**
 * What a stop does to an approval under way, which every host states: it cancels what has not landed
 * yet, while a batch that already landed stays landed and is named in the report.
 */
const APPROVAL_STOP_TEXT = `/${STOP_COMMAND_NAME} cancels it before anything more lands`

/** The name and help text of `/makina-approve`, the one definition the core and the Claude Code mod catalog share. */
const APPROVE_COMMAND_TEXT = {
  name: APPROVE_COMMAND_NAME,
  description: `Approve a reviewed planning branch by squash-merging ${APPROVAL_LANDING}, retaining the planning branch; with no argument, every pending batch in dependency order. Starts no implementation unless ${APPROVE_START_FLAG} follows the target, which starts the run of the one plan the approval published. The report arrives in this conversation when the approval settles; ${APPROVAL_STOP_TEXT}.`,
} as const

/** The sentence that ends the outcome of an approval asked to start a run when it published several plans, so none was started. */
const APPROVAL_START_MANY_TEXT = `Start them one after another with /${IMPLEMENT_COMMAND_NAME}.`

/** Whitespace at the end of a text. */
const TRAILING_WHITESPACE = /\s$/u

/**
 * An approval's argument text as its target and whether it asks for the run to start: the target is
 * everything before a final `--start`, so the flag is read only as the last word. A bare `--start` has
 * no target, which keeps the approval's own refusal of a missing target.
 */
function approvalArguments(text: string): { readonly target: string; readonly start: boolean } {
  const argument = text.trim()
  if (!argument.endsWith(APPROVE_START_FLAG)) {
    return { target: argument, start: false }
  }
  const before = argument.slice(0, -APPROVE_START_FLAG.length)
  if (before !== "" && !TRAILING_WHITESPACE.test(before)) {
    return { target: argument, start: false }
  }
  return { target: before.trim(), start: true }
}

export {
  APPROVAL_LANDING,
  APPROVAL_START_MANY_TEXT,
  APPROVAL_STOP_TEXT,
  APPROVE_COMMAND_TEXT,
  approvalArguments,
  LEGACY_APPROVAL_PREFIX,
}

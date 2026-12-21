import {
  APPROVE_COMMAND_NAME,
  BASE_BRANCH_CONFIG_KEY,
  IMPLEMENT_COMMAND_NAME,
  STOP_COMMAND_NAME,
} from "./commandText.ts"
import {
  APPROVE_AND_START_LABEL,
  APPROVE_CONFIRM_LABEL,
  APPROVE_START_FLAG,
  approveQuestion,
} from "./nowAction.ts"

/** The name of the operation that keeps why a manual approval did not land. */
const APPROVAL_OPERATION = "Approval"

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

/** How the report of a landed approval ends: the approval itself starts no run. */
const APPROVAL_NOT_STARTED_CLAUSE = "; implementation not started."

/** A legacy draft's publication note precedes any cleanup warning. */
const LEGACY_APPROVAL_NOTE =
  "Approval only publishes and commits the plan; implementation was not started."

/**
 * The report of an approval that starts the run of its one published plan next: it ends at the
 * landing, since the start line that follows says the rest and a report that said nothing was started
 * would be contradicted by it. Keep a legacy draft's cleanup warning when removing its note.
 */
function reportBeforeStart(report: string): string {
  if (!report.endsWith(APPROVAL_NOT_STARTED_CLAUSE)) {
    return report.replace(`\n\n${LEGACY_APPROVAL_NOTE}`, "")
  }
  return `${report.slice(0, -APPROVAL_NOT_STARTED_CLAUSE.length)}.`
}

/** Whitespace at the end of a text. */
const TRAILING_WHITESPACE = /\s$/u

/**
 * An approval's argument text as its target and whether it asks for the run to start: the target is
 * everything before a final `--start`, so the flag is read only as the last word. A bare `--start` has
 * no target, so approval considers every pending batch.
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

/** The typed command has already selected whether to start, so confirm that exact choice. */
function approvalConfirmation(text: string): { question: string; confirmLabel: string } {
  const { target, start } = approvalArguments(text)
  const question = approveQuestion(target)
  if (start) {
    return {
      question: `${question} If approval publishes exactly one plan, Makina will start implementing it automatically.`,
      confirmLabel: APPROVE_AND_START_LABEL,
    }
  }
  return { question, confirmLabel: APPROVE_CONFIRM_LABEL }
}

export {
  APPROVAL_LANDING,
  APPROVAL_NOT_STARTED_CLAUSE,
  APPROVAL_OPERATION,
  APPROVAL_START_MANY_TEXT,
  APPROVAL_STOP_TEXT,
  APPROVE_COMMAND_TEXT,
  approvalArguments,
  approvalConfirmation,
  LEGACY_APPROVAL_NOTE,
  LEGACY_APPROVAL_PREFIX,
  reportBeforeStart,
}

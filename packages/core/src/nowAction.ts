/**
 * What an action of the Now view runs and asks: the command a press leads to, and the confirmation
 * dialog that comes first, with each choice that confirms and what it runs. One definition for both
 * hosts. Pure, and imports only pure modules, so the Claude Code mod can load it in its loader.
 */
import {
  APPROVE_COMMAND_NAME,
  IMPLEMENT_COMMAND_NAME,
  PLAN_COMMAND_NAME,
  REPAIR_COMMAND_NAME,
  RETRY_TASK_COMMAND_NAME,
  STOP_PLAN_COMMAND_TEXT,
  WATCH_COMMAND_TEXT,
  WATCH_STOP_ARGUMENT,
} from "./commandText.ts"
import { itemLabel } from "./nowViewText.ts"
import type { NowAction } from "./nowViewTypes.ts"

/** The flag that approves a plan and then starts it in one step; the approval command reads it. */
const APPROVE_START_FLAG = "--start"
/** Both hosts can queue a command after confirmation. Its item must still belong to this tracker. */
const ITEM_TRACKER_FLAG = "--tracker"

/**
 * The confirm labels. The host's ask answers with the pick or with typed text alike, so a label a
 * person might type would confirm by typing. Each label ends in a check mark, which the person does
 * not type and the host returns unchanged (it turns a no-break space into a plain space, so spacing
 * cannot mark a pick), so only the pick of its option confirms. Approving without starting is the one
 * choice that names what it does in plain words.
 */
const APPROVE_CONFIRM_LABEL = "Approve it ✓"
const APPROVE_AND_START_LABEL = "Approve and start ✓"
const APPROVE_ONLY_LABEL = "Approve only"
const START_CONFIRM_LABEL = "Start it ✓"
const RESUME_CONFIRM_LABEL = "Resume it ✓"
const STOP_PLAN_CONFIRM_LABEL = "Stop it ✓"
const RETRY_CONFIRM_LABEL = "Retry it ✓"
const CHECK_CONFIRM_LABEL = "Check and act ✓"
const ITEM_CONFIRM_LABEL = "Take it up ✓"
const REPAIR_CONFIRM_LABEL = "Review it ✓"
const PLAN_CONFIRM_LABEL = "Plan it ✓"
const DISMISS_CONFIRM_LABEL = "Dismiss it ✓"
const WATCH_CONFIRM_LABEL = "Start the watch ✓"

/** Characters of a goal the question of planning it again quotes. */
const QUOTED_GOAL_CHARACTERS = 120

/** The label of the dialog's other choice; it, a dismissal or any typed text runs nothing. */
const CANCEL_LABEL = "Cancel"

/** A command a press runs: its name and the argument text it is given. */
interface ActionCommand {
  readonly name: string
  readonly args: string
  readonly displayArgs?: string
}

/** One choice that confirms: its label, and the command it runs. */
interface ActionChoice extends ActionCommand {
  readonly label: string
}

/** The confirmation an action asks first: its question, each choice that confirms and the one that does not. */
interface ActionSteps {
  readonly question: string
  readonly choices: readonly ActionChoice[]
  readonly cancel: string
}

/** The approval's question for `target`, or for every pending batch when there is none. */
function approveQuestion(target: string): string {
  if (target) {
    return `Approve ${target} and squash-merge it into the configured base branch?`
  }
  return "Approve every pending planning batch and squash-merge them into the configured base branch?"
}

/** The command `name` with `words` as its arguments, or none when a word it needs is missing. */
function commandOf(name: string, ...words: (string | undefined)[]): ActionCommand | undefined {
  if (words.some((word) => word === undefined || word === "")) {
    return undefined
  }
  return { name, args: words.join(" ") }
}

/**
 * The command to display for `action`. Dispatch the confirmed choice from {@link actionSteps} so
 * the item stays bound to its tracker. View-only actions and actions missing an argument have
 * no command.
 */
function actionCommand(action: NowAction): ActionCommand | undefined {
  switch (action.kind) {
    case "approve":
      return commandOf(APPROVE_COMMAND_NAME, action.target)
    case "start":
    case "resume":
    case "check":
      return commandOf(IMPLEMENT_COMMAND_NAME, action.plan)
    case "item":
      if (!(action.destination?.tracker && action.destination.location)) {
        return undefined
      }
      return commandOf(IMPLEMENT_COMMAND_NAME, action.item)
    case "stop":
      // An operation is stopped by its own name; a plan's run by the plan's.
      return commandOf(STOP_PLAN_COMMAND_TEXT.name, action.target ?? action.plan)
    case "retry":
      return commandOf(RETRY_TASK_COMMAND_NAME, action.plan, action.task)
    case "repair":
      return commandOf(REPAIR_COMMAND_NAME, action.target)
    case "plan":
      return commandOf(PLAN_COMMAND_NAME, action.target)
    case "dismiss":
      // The stop command also removes the notice of work that already ended.
      return commandOf(STOP_PLAN_COMMAND_TEXT.name, action.target)
    case "watch":
      return { name: WATCH_COMMAND_TEXT.name, args: "" }
    case "unwatch":
      return { name: WATCH_COMMAND_TEXT.name, args: WATCH_STOP_ARGUMENT }
    default:
      return undefined
  }
}

/** `text` quoted in a question, cut where it is long. */
function quoted(text: string): string {
  if (text.length <= QUOTED_GOAL_CHARACTERS) {
    return text
  }
  return `${text.slice(0, QUOTED_GOAL_CHARACTERS)}…`
}

/** The command may be queued, so describe both outcomes even when the view shows a live run. */
function retryEffect(failedCount?: number): string {
  let count = ""
  if (failedCount !== undefined) {
    count = ` (${failedCount} currently failed)`
  }
  return `The command checks this task's retry budget. A live run queues only this task. Otherwise the plan resumes and any eligible failed task can retry${count}.`
}

/** The question and the confirming label of an action that has one choice, by its kind. */
function singleStep(action: NowAction, command: ActionCommand): [string, string] | undefined {
  switch (action.kind) {
    case "start":
      return [`Start implementing ${action.plan}?`, START_CONFIRM_LABEL]
    case "resume":
      return [`Resume implementing ${action.plan}?`, RESUME_CONFIRM_LABEL]
    case "stop":
      return [
        action.question ??
          `Stop ${action.plan ?? action.target}? Active work is interrupted and landed work is preserved.`,
        STOP_PLAN_CONFIRM_LABEL,
      ]
    case "retry":
      return [
        `Retry ${action.task} of ${action.plan}? ${retryEffect(action.failedCount)}`,
        RETRY_CONFIRM_LABEL,
      ]
    case "check":
      return [
        `Handle the request for ${action.plan}? Makina may land a merged request, stop a closed one, or run agents and checks, push changes and post a comment.`,
        CHECK_CONFIRM_LABEL,
      ]
    case "item":
      return [
        `Take up ${itemLabel(command.args)} on ${action.destination?.location} now? Makina will read and implement it as the settings say.`,
        ITEM_CONFIRM_LABEL,
      ]
    case "repair":
      return [`Review ${action.target} so that it can be approved?`, REPAIR_CONFIRM_LABEL]
    case "plan":
      return [`Plan this goal again: ${quoted(command.args)}`, PLAN_CONFIRM_LABEL]
    case "dismiss":
      return ["Dismiss this notice? Nothing else changes.", DISMISS_CONFIRM_LABEL]
    case "watch":
      return ["Start the watch of this repository?", WATCH_CONFIRM_LABEL]
    case "unwatch":
      return [action.question ?? "Stop the watch?", STOP_PLAN_CONFIRM_LABEL]
    default:
      return undefined
  }
}

/** The confirmation of an approval: one choice, or two when the batch holds one plan that may be started with it. */
function approveSteps(action: NowAction, command: ActionCommand): ActionSteps {
  const question = approveQuestion(command.args)
  if (action.start === true) {
    return {
      question,
      choices: [
        {
          label: APPROVE_AND_START_LABEL,
          name: command.name,
          args: `${command.args} ${APPROVE_START_FLAG}`,
        },
        { label: APPROVE_ONLY_LABEL, ...command },
      ],
      cancel: CANCEL_LABEL,
    }
  }
  return {
    question,
    choices: [{ label: APPROVE_CONFIRM_LABEL, ...command }],
    cancel: CANCEL_LABEL,
  }
}

/**
 * The confirmation a press on `action` shows first, or undefined for an action that runs no command
 * (a log or a plan to open, or one that lacks what its command needs).
 */
function actionSteps(action: NowAction): ActionSteps | undefined {
  const command = actionCommand(action)
  if (command === undefined) {
    return undefined
  }
  if (action.kind === "approve") {
    return approveSteps(action, command)
  }
  const single = singleStep(action, command)
  if (single === undefined) {
    return undefined
  }
  const [question, label] = single
  if (action.kind === "item") {
    const args = `${ITEM_TRACKER_FLAG} ${action.destination?.tracker} ${command.args}`
    return {
      question,
      choices: [{ label, name: command.name, args, displayArgs: command.args }],
      cancel: CANCEL_LABEL,
    }
  }
  return { question, choices: [{ label, ...command }], cancel: CANCEL_LABEL }
}

/**
 * How long a sent run request stays deduplicated while the dashboard cannot
 * yet observe it: the queued command must still reach a model turn that starts
 * or stops the run. Two minutes covers a queued turn without blocking retries for long.
 */
const RUN_ADMISSION_GRACE_MS = 120_000

export type { ActionChoice, ActionCommand, ActionSteps }
export {
  APPROVE_AND_START_LABEL,
  APPROVE_CONFIRM_LABEL,
  APPROVE_ONLY_LABEL,
  APPROVE_START_FLAG,
  actionCommand,
  actionSteps,
  approveQuestion,
  CANCEL_LABEL,
  CHECK_CONFIRM_LABEL,
  DISMISS_CONFIRM_LABEL,
  ITEM_CONFIRM_LABEL,
  ITEM_TRACKER_FLAG,
  PLAN_CONFIRM_LABEL,
  REPAIR_CONFIRM_LABEL,
  RESUME_CONFIRM_LABEL,
  RETRY_CONFIRM_LABEL,
  RUN_ADMISSION_GRACE_MS,
  retryEffect,
  START_CONFIRM_LABEL,
  STOP_PLAN_CONFIRM_LABEL,
  WATCH_CONFIRM_LABEL,
}

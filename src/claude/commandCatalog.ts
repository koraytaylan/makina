/**
 * The names, help text and argument hints of the Phase 4 mod commands. The mod registers these with
 * Claude Code and the engine serves each one, so both read this catalog. Commands the core also
 * defines take their name and description from commandText.ts, the one definition both hosts share.
 * The module imports only pure modules (the text module and the model picker's constants), so the
 * mod can load it inside Claude's loader.
 */

import { APPROVE_COMMAND_TEXT, LEGACY_APPROVAL_PREFIX } from "../approvalWording.ts"
import {
  CONFIG_COMMAND_NAME,
  CONFIRM_FLAG,
  configKeyList,
  IMPLEMENT_COMMAND_NAME,
  INIT_COMMAND_TEXT,
  MODEL_RESET_COMMAND_NAME,
  PLAN_COMMAND_NAME,
  REPAIR_COMMAND_NAME,
  RESET_SCOPE_TEXT,
  STOP_COMMAND_NAME,
  STOP_PLAN_ARGUMENT_HINT,
  STOP_PLAN_COMMAND_TEXT,
  STOP_SCOPE_TEXT,
  SUMMARY_ARGUMENT_HINT,
  SUMMARY_COMMAND_NAME,
} from "../commandText.ts"
import { INHERIT_MODEL } from "../modelPicker.ts"
import { PANE_TITLE } from "./paneModel.ts"
import { MODEL_EFFORT_SEPARATOR } from "./sessionModel.ts"

/** One mod command as the mod registers it with Claude Code. */
interface ClaudeCommandSpec {
  readonly name: string
  readonly description: string
  readonly argumentHint?: string
  /** The mod opens the dashboard pane once the command succeeds; never passed to Claude Code. */
  readonly opensPane?: true
}

/** The name of the role model command, which its usage line names. */
const MODEL_COMMAND_NAME = "makina-model"

/** The stop-plan description of the second host: its confirmation is a dialog first, or the confirm flag. */
const CLAUDE_STOP_PLAN_DESCRIPTION = `Request an immediate stop for a specific Makina implementation run: the host interrupts active work and preserves landed work. Pass the plan explicitly; this stop needs no confirmation. /${STOP_COMMAND_NAME} stops every run in the checkout, after a dialog in an interactive session or with ${CONFIRM_FLAG} otherwise.`

/** The name of the command that retries one failed task, which a failed task row's button runs. */
const RETRY_TASK_COMMAND_NAME = "makina-retry-task"

/**
 * The name of the mod's own requests to the engine: the dashboard pane's model and the progress band's
 * reading. It is deliberately absent from the catalog below, so Claude Code never registers it and no
 * person can type it; the engine serves it through host_command and accepts only the request arguments.
 */
const MOD_REQUEST_COMMAND_NAME = "makina-mod-request"

/**
 * The mod's request for the plans a bare /makina-implement may start, answered one plan per line in
 * plan-number order; an interactive session asks which one to start when there are several.
 */
const IMPLEMENT_CHOICES_REQUEST_ARGUMENT = "--implement-choices"

/** The catalog, in registration order; the literal types keep each name checkable by its handler table. */
const CLAUDE_COMMAND_CATALOG = [
  {
    ...INIT_COMMAND_TEXT,
    argumentHint: "[folder]",
  },
  {
    name: STOP_COMMAND_NAME,
    description: `Stop ${STOP_SCOPE_TEXT}, and abort this session's turn.`,
    argumentHint: `[${CONFIRM_FLAG}]`,
  },
  {
    name: STOP_PLAN_COMMAND_TEXT.name,
    description: CLAUDE_STOP_PLAN_DESCRIPTION,
    argumentHint: STOP_PLAN_ARGUMENT_HINT,
  },
  {
    name: CONFIG_COMMAND_NAME,
    description: `Show the ${PANE_TITLE} factory settings, or set ${configKeyList(" or ")}.`,
    argumentHint: "[<setting> <value>]",
  },
  {
    name: MODEL_COMMAND_NAME,
    description: `Set one role's model as <model>${MODEL_EFFORT_SEPARATOR}<effort>, or ${INHERIT_MODEL} the main chat model.`,
    argumentHint: `<role> <model-and-effort or ${INHERIT_MODEL}>`,
  },
  {
    name: MODEL_RESET_COMMAND_NAME,
    description: `Remove ${RESET_SCOPE_TEXT} so all roles inherit the main chat model.`,
    argumentHint: `[${CONFIRM_FLAG}]`,
  },
  {
    ...APPROVE_COMMAND_TEXT,
    argumentHint: `[<branch, number or ${LEGACY_APPROVAL_PREFIX}<number>>] [${CONFIRM_FLAG}]`,
  },
  {
    name: SUMMARY_COMMAND_NAME,
    description: `Open the ${PANE_TITLE} dashboard pane in an interactive session, or summarize the ${PANE_TITLE} plans and runs as text.`,
    argumentHint: SUMMARY_ARGUMENT_HINT,
    opensPane: true,
  },
  {
    name: PLAN_COMMAND_NAME,
    description:
      "Plan an objective in the background without a model turn: discovery proposes the plans, its decisions are asked in dialogs, and the reviewed planning branch is reported when it is ready.",
    argumentHint: "<objective>",
    opensPane: true,
  },
  {
    name: IMPLEMENT_COMMAND_NAME,
    description: `Start the implementation run of a published plan in the background without a model turn, or bare, of the one approved plan waiting to be implemented; the run shows in the ${PANE_TITLE} pane, and its summary arrives when it settles.`,
    argumentHint: "[plan dir or number]",
    opensPane: true,
  },
  {
    name: REPAIR_COMMAND_NAME,
    description:
      "Repair the named plans, or every plan with an unfinished run, in the background without a model turn; the verified outcome arrives as a summary.",
    argumentHint: "[plan]",
    opensPane: true,
  },
  {
    name: RETRY_TASK_COMMAND_NAME,
    description:
      "Retry one failed task of a plan with a fresh budget: inside its run while the run is live, else by resuming the run, which retries every failed task.",
    argumentHint: "<plan dir or number> <task id>",
  },
] as const satisfies readonly ClaudeCommandSpec[]

/** The name of every mod command. */
type ClaudeCommandName = (typeof CLAUDE_COMMAND_CATALOG)[number]["name"]

/** Separates the words of a command's argument text: any run of whitespace. */
const ARGUMENT_SEPARATOR = /\s+/u

/** The non-empty words of a command's argument text. */
function argumentWords(args: string): string[] {
  return args
    .trim()
    .split(ARGUMENT_SEPARATOR)
    .filter((word) => word !== "")
}

/** A mod command's usage line: its slash name followed by the argument hint the catalog gives it. */
function commandUsage(name: ClaudeCommandName): string {
  const hint = CLAUDE_COMMAND_CATALOG.find((spec) => spec.name === name)?.argumentHint
  return `/${name} ${hint ?? ""}`.trimEnd()
}

/** Splits the argument text and separates the --yes confirmation from the rest. */
function parseConfirmation(args: string): { readonly confirmed: boolean; readonly rest: string } {
  const words = argumentWords(args)
  return {
    confirmed: words.includes(CONFIRM_FLAG),
    rest: words.filter((word) => word !== CONFIRM_FLAG).join(" "),
  }
}

/**
 * The label a mod command is named by in its outcomes, `/<name>`; the one spelling of it. Claude Code
 * already names the plugin before a command's reply, so the label does not repeat it.
 */
function commandLabel(name: string): string {
  return `/${name}`
}

export type { ClaudeCommandName, ClaudeCommandSpec }
export {
  argumentWords,
  CLAUDE_COMMAND_CATALOG,
  CLAUDE_STOP_PLAN_DESCRIPTION,
  commandLabel,
  commandUsage,
  IMPLEMENT_CHOICES_REQUEST_ARGUMENT,
  MOD_REQUEST_COMMAND_NAME,
  MODEL_COMMAND_NAME,
  parseConfirmation,
  RETRY_TASK_COMMAND_NAME,
}

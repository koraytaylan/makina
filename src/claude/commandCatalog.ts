/**
 * The names, help text and argument hints of the Phase 4 mod commands. The mod registers these with
 * Claude Code and the engine serves each one, so both read this catalog. Commands the core also
 * defines take their name and description from commandText.ts, the one definition both hosts share.
 * The module imports only that pure text module, so the mod can load it inside Claude's loader.
 */

import { INIT_COMMAND_TEXT, STOP_PLAN_COMMAND_TEXT } from "../commandText.ts"

/** One mod command as the mod registers it with Claude Code. */
interface ClaudeCommandSpec {
  readonly name: string
  readonly description: string
  readonly argumentHint?: string
}

/** The name of the stop command, which the mod also aborts the session's turn for. */
const STOP_COMMAND_NAME = "makina-stop"

/** The name of the model reset command. */
const MODEL_RESET_COMMAND_NAME = "makina-model-reset"

/** The name of the summary command, which its paging footer names. */
const SUMMARY_COMMAND_NAME = "makina"

/** The name of the factory settings command, which its usage line names. */
const CONFIG_COMMAND_NAME = "makina-config"

/** The name of the role model command, which its usage line names. */
const MODEL_COMMAND_NAME = "makina-model"

/** The flag a destructive command needs before it acts; the mod API exposes no confirmation dialog. */
const CONFIRM_FLAG = "--yes"

/** The catalog, in registration order; the literal types keep each name checkable by its handler table. */
const CLAUDE_COMMAND_CATALOG = [
  {
    ...INIT_COMMAND_TEXT,
    argumentHint: "[folder]",
  },
  {
    name: STOP_COMMAND_NAME,
    description:
      "Stop every live Makina run and plan approval in this checkout, and abort this session's turn.",
    argumentHint: `[${CONFIRM_FLAG}]`,
  },
  {
    ...STOP_PLAN_COMMAND_TEXT,
    argumentHint: "<plan>",
  },
  {
    name: CONFIG_COMMAND_NAME,
    description:
      "Show the Makina factory settings, or set base_branch, land_strategy or concurrency.",
    argumentHint: "[<setting> <value>]",
  },
  {
    name: MODEL_COMMAND_NAME,
    description: "Set one role's model as <model>#<effort>, or inherit the main chat model.",
    argumentHint: "<role> <model-and-effort or inherit>",
  },
  {
    name: MODEL_RESET_COMMAND_NAME,
    description: "Remove every role model override so all roles inherit the main chat model.",
    argumentHint: `[${CONFIRM_FLAG}]`,
  },
  {
    name: SUMMARY_COMMAND_NAME,
    description: "Summarize the Makina plans and runs in this checkout as text.",
    argumentHint: "[page]",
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

/** The label a mod command is named by in its outcomes, `makina /<name>`; the one spelling of it. */
function commandLabel(name: string): string {
  return `makina /${name}`
}

export type { ClaudeCommandName, ClaudeCommandSpec }
export {
  argumentWords,
  CLAUDE_COMMAND_CATALOG,
  CONFIG_COMMAND_NAME,
  CONFIRM_FLAG,
  commandLabel,
  commandUsage,
  MODEL_COMMAND_NAME,
  MODEL_RESET_COMMAND_NAME,
  parseConfirmation,
  STOP_COMMAND_NAME,
  SUMMARY_COMMAND_NAME,
}

/**
 * The names, help text and argument hints of the Phase 4 mod commands. The mod registers these with
 * Claude Code and the engine serves each one, so both read this pure catalog. It has no imports, so
 * the mod can load it inside Claude's loader.
 */

/** One mod command as the mod registers it with Claude Code. */
interface ClaudeCommandSpec {
  readonly name: string
  readonly description: string
  readonly argumentHint?: string
}

/** The catalog, in registration order; the literal types keep each name checkable by its handler table. */
const CLAUDE_COMMAND_CATALOG = [
  {
    name: "makina-init",
    description:
      "Initialize this folder or a path, commit the scaffold on develop, then restart Claude Code there.",
    argumentHint: "[folder]",
  },
  {
    name: "makina-stop",
    description:
      "Stop every live Makina run and plan approval in this checkout, and abort this session's turn.",
    argumentHint: "[--yes]",
  },
  {
    name: "makina-stop-plan",
    description:
      "Request an immediate stop for one Makina implementation run, preserving landed work.",
    argumentHint: "<plan>",
  },
  {
    name: "makina-config",
    description:
      "Show the Makina factory settings, or set base_branch, land_strategy or concurrency.",
    argumentHint: "[<setting> <value>]",
  },
  {
    name: "makina-model",
    description: "Set one role's model as <model>#<effort>, or inherit the main chat model.",
    argumentHint: "<role> <model-and-effort or inherit>",
  },
  {
    name: "makina-model-reset",
    description: "Remove every role model override so all roles inherit the main chat model.",
    argumentHint: "[--yes]",
  },
  {
    name: "makina",
    description: "Summarize the Makina plans and runs in this checkout as text.",
    argumentHint: "[page]",
  },
] as const satisfies readonly ClaudeCommandSpec[]

/** The name of every mod command. */
type ClaudeCommandName = (typeof CLAUDE_COMMAND_CATALOG)[number]["name"]

/** The stop command the mod also aborts the session's turn for. */
const STOP_COMMAND_NAME = "makina-stop"

/** The flag a destructive command needs before it acts; the mod API exposes no confirmation dialog. */
const CONFIRM_FLAG = "--yes"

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

export type { ClaudeCommandName, ClaudeCommandSpec }
export {
  argumentWords,
  CLAUDE_COMMAND_CATALOG,
  CONFIRM_FLAG,
  commandUsage,
  parseConfirmation,
  STOP_COMMAND_NAME,
}

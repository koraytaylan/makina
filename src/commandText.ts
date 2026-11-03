/**
 * The slash command names both hosts define (`/makina-stop`, `/makina-config` and `/makina-model-reset`),
 * and the name and help text of the commands both hosts show (`/makina-init`, with one text, and
 * `/makina-stop-plan`, with one text per host confirmation). The core registration in plugin.ts, the
 * OpenCode TUI and the Claude mod catalog (claude/commandCatalog.ts) read these, so each name and text
 * is defined once. Pure constants with no imports, so the mod can load them inside Claude's loader.
 */

/** `/makina-stop`, the kill switch: a confirmation dialog on OpenCode, `--yes` on Claude Code. */
const STOP_COMMAND_NAME = "makina-stop"

/** `/makina-implement`, the OpenCode implementation command; its prefix is parsed from this name. */
const IMPLEMENT_COMMAND_NAME = "makina-implement"

/** `/makina-plan`, the OpenCode planning command; its prefix is parsed from this name. */
const PLAN_COMMAND_NAME = "makina-plan"

/** `/makina-approve`, the OpenCode approval command; its prefix is parsed from this name. */
const APPROVE_COMMAND_NAME = "makina-approve"

/** `/makina-repair`, the OpenCode repair command; its prefix is parsed from this name. */
const REPAIR_COMMAND_NAME = "makina-repair"

/** `/makina-config`, the factory settings editor. */
const CONFIG_COMMAND_NAME = "makina-config"

/** `/makina-model-reset`, which removes every role model override. */
const MODEL_RESET_COMMAND_NAME = "makina-model-reset"

/** `/makina-init`, which the core registers and the mod catalog lists. */
const INIT_COMMAND_TEXT = {
  name: "makina-init",
  description:
    "Initialize this folder or a relative/absolute path, commit the scaffold on develop, and say where to open the session.",
} as const

/** The argument hint of `/makina-stop-plan`: its plan is required, so a bare command stops nothing. */
const STOP_PLAN_ARGUMENT_HINT = "<plan>"

/** The plan a `/makina-stop-plan` usage line gives as its example. */
const STOP_PLAN_EXAMPLE_ARGUMENT = "1"

/**
 * `/makina-stop-plan`, which the core registers and the mod catalog lists. Each host shows only its own
 * `/makina-stop` confirmation: a dialog on OpenCode, `--yes` on Claude Code.
 */
const STOP_PLAN_DESCRIPTION = `Request an immediate stop for a specific Makina implementation run: the host interrupts active role turns and gates and preserves landed work. Pass the plan explicitly; use /${STOP_COMMAND_NAME} to stop every run in the checkout, confirmed`

const STOP_PLAN_COMMAND_TEXT = {
  name: "makina-stop-plan",
  opencodeDescription: `${STOP_PLAN_DESCRIPTION} in a dialog on OpenCode.`,
  claudeDescription: `${STOP_PLAN_DESCRIPTION} with --yes on Claude Code.`,
} as const

export {
  APPROVE_COMMAND_NAME,
  CONFIG_COMMAND_NAME,
  IMPLEMENT_COMMAND_NAME,
  INIT_COMMAND_TEXT,
  MODEL_RESET_COMMAND_NAME,
  PLAN_COMMAND_NAME,
  REPAIR_COMMAND_NAME,
  STOP_COMMAND_NAME,
  STOP_PLAN_ARGUMENT_HINT,
  STOP_PLAN_COMMAND_TEXT,
  STOP_PLAN_EXAMPLE_ARGUMENT,
}

/**
 * The name and help text of the two slash commands that both hosts define. The core registration in
 * plugin.ts and the Claude mod catalog (claude/commandCatalog.ts) read these, so each text is defined
 * once. Pure constants with no imports, so the mod can load them inside Claude's loader.
 */

/** `/makina-init`, which the core registers and the mod catalog lists. */
const INIT_COMMAND_TEXT = {
  name: "makina-init",
  description:
    "Initialize this folder or a relative/absolute path, commit the scaffold on develop, and say where to open the session.",
} as const

/** `/makina-stop-plan`, which the core registers and the mod catalog lists. */
const STOP_PLAN_COMMAND_TEXT = {
  name: "makina-stop-plan",
  description:
    "Request an immediate stop for a specific Makina implementation run: the host interrupts active role turns and gates and preserves landed work. Pass the plan explicitly; use /makina-stop to stop every run in the checkout, confirmed in a dialog on OpenCode or with --yes on Claude Code.",
} as const

export { INIT_COMMAND_TEXT, STOP_PLAN_COMMAND_TEXT }

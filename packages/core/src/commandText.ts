/**
 * The slash command names both hosts define (`/makina-stop`, `/makina-config` and `/makina-model-reset`),
 * and the name and help text of the commands both hosts show (`/makina-init`, with one text, and
 * `/makina-stop-plan`, with one text per host confirmation, and `/makina-watch`). The core commands and tools
 * (pluginCommands.ts, pluginConfigTool.ts) and each host's adapter read these, so each name and
 * text is defined once. The factory settings `/makina-config` edits are defined here too, with the
 * config tool's description. Pure constants and one pure text helper, importing only the pure
 * types module, so the mod's host loader can load them.
 */

/** `/makina-stop`, the kill switch: confirmed by a dialog where the host offers one, `--yes` otherwise. */
const STOP_COMMAND_NAME = "makina-stop"
/** What a view says under work that runs: how to stop it. */
const STOP_EVERY_RUN_TEXT = `/${STOP_COMMAND_NAME} stops every run`

/** `/makina-implement`, the implementation command; its prefix is parsed from this name. */
const IMPLEMENT_COMMAND_NAME = "makina-implement"

/** `/makina-plan`, the planning command; its prefix is parsed from this name. */
const PLAN_COMMAND_NAME = "makina-plan"

/** `/makina-approve`, the approval command; its prefix is parsed from this name. */
const APPROVE_COMMAND_NAME = "makina-approve"

/** `/makina-repair`, the repair command; its prefix is parsed from this name. */
const REPAIR_COMMAND_NAME = "makina-repair"

/** `/makina-retry-task`, which retries one failed task of a plan's run with a fresh budget. */
const RETRY_TASK_COMMAND_NAME = "makina-retry-task"

/** The arguments of `/makina-retry-task`: the plan, then the task. */
const RETRY_TASK_ARGUMENT_HINT = "<plan dir or number> <task id>"

/** The name and help text of `/makina-retry-task`, the one definition the core and the Claude Code mod catalog share. */
const RETRY_TASK_COMMAND_TEXT = {
  name: RETRY_TASK_COMMAND_NAME,
  description:
    "Retry an eligible failed task in its live run, or resume the plan so eligible failed tasks can retry.",
} as const

/** The product's name as a person reads it at the start of a line: the status, band and transcript prefixes. */
const PRODUCT_NAME = "makina"

/** `/makina`, the summary and dashboard command both hosts show; its paging footer names it. */
const SUMMARY_COMMAND_NAME = "makina"

/** The page argument of `/makina`, which is optional: the first page when none is given. */
const SUMMARY_ARGUMENT_HINT = "[page]"

/** `/makina-config`, the factory settings editor. */
const CONFIG_COMMAND_NAME = "makina-config"

/** `/makina-model`, the role model command: a typed role and model on Claude Code, an overview of every role's model on OpenCode. */
const MODEL_COMMAND_NAME = "makina-model"

/** `/makina-model-reset`, which removes every role model override. */
const MODEL_RESET_COMMAND_NAME = "makina-model-reset"

/** The base branch setting, which the editor takes as text. */
const BASE_BRANCH_CONFIG_KEY = "base_branch" as const

/** The land strategy setting, which the editor takes as text. */
const LAND_STRATEGY_CONFIG_KEY = "land_strategy" as const

/** The one top-level key the editor takes as a number; every other editable key takes text. */
const CONCURRENCY_CONFIG_KEY = "concurrency" as const

/** The gate execution bound, which the editor does not own; it is set in the settings file. */
const GATE_SLOTS_CONFIG_KEY = "gate_slots" as const

/** The only top-level keys the editor may rewrite; all tables remain outside editor ownership. */
const CONFIG_EDIT_KEYS = [
  BASE_BRANCH_CONFIG_KEY,
  LAND_STRATEGY_CONFIG_KEY,
  CONCURRENCY_CONFIG_KEY,
] as const

/** The setting names as a list, closed by `lastSeparator` (such as " or " or ", and "). */
function configKeyList(lastSeparator: string): string {
  return `${CONFIG_EDIT_KEYS.slice(0, -1).join(", ")}${lastSeparator}${CONFIG_EDIT_KEYS.slice(-1)}`
}

/** `/makina-init`, which the core registers and the mod catalog lists. */
const INIT_COMMAND_TEXT = {
  name: "makina-init",
  description:
    "Set up this folder or a relative/absolute path: where work comes from (plans in the repository, GitHub, GitLab, Azure DevOps or Jira), how it is delivered and its limits and models, asked as a wizard or given as flags. Only plans kept in the repository add a commit, on the branch it is on.",
} as const

/** The flag a destructive command needs before it acts when no dialog confirms it (a session with no dialog). */
const CONFIRM_FLAG = "--yes"

/** The argument hint of `/makina-stop-plan`: its plan is required, so a bare command stops nothing. */
const STOP_PLAN_ARGUMENT_HINT = "<plan>"

/** The plan a `/makina-stop-plan` usage line gives as its example. */
const STOP_PLAN_EXAMPLE_ARGUMENT = "1"

/**
 * What /makina-stop stops: its catalog description, its confirmation dialog and the scope clause of
 * the stop-plan description all state it.
 */
const STOP_SCOPE_TEXT = "every live Makina run, plan approval, auto mode and watch in this checkout"

/**
 * `/makina-stop-plan`, which the core registers and the mod catalog lists. Each host shows only its own
 * `/makina-stop` confirmation clause, which each host appends.
 */
const STOP_PLAN_DESCRIPTION = `Request an immediate stop for a specific Makina implementation run: the host interrupts active work and preserves landed work. Pass the plan explicitly; use /${STOP_COMMAND_NAME} to stop ${STOP_SCOPE_TEXT}, confirmed`

/**
 * What /makina-model-reset removes: its catalog description, its confirmation dialog and its reset
 * output all state it.
 */
const RESET_SCOPE_TEXT = "every role model override"

const STOP_PLAN_COMMAND_TEXT = {
  name: "makina-stop-plan",
} as const

/** `/makina-watch`, continuous mode, which both hosts define with this one text. */
const WATCH_COMMAND_TEXT = {
  name: "makina-watch",
  description:
    "Start continuous mode: it implements the plans that are ready, follows every request in review to its merge and takes new work from the configured source, until /makina-watch stop or /makina-stop ends it. /makina-watch status says what it is doing.",
} as const

/** The argument that ends the watch. */
const WATCH_STOP_ARGUMENT = "stop"

/** The argument that describes the watch. */
const WATCH_STATUS_ARGUMENT = "status"

/** The argument hint of `/makina-watch`: bare starts it. */
const WATCH_ARGUMENT_HINT = `[${WATCH_STOP_ARGUMENT}|${WATCH_STATUS_ARGUMENT}]`

export {
  APPROVE_COMMAND_NAME,
  BASE_BRANCH_CONFIG_KEY,
  CONCURRENCY_CONFIG_KEY,
  CONFIG_COMMAND_NAME,
  CONFIG_EDIT_KEYS,
  CONFIRM_FLAG,
  configKeyList,
  GATE_SLOTS_CONFIG_KEY,
  IMPLEMENT_COMMAND_NAME,
  INIT_COMMAND_TEXT,
  LAND_STRATEGY_CONFIG_KEY,
  MODEL_COMMAND_NAME,
  MODEL_RESET_COMMAND_NAME,
  PLAN_COMMAND_NAME,
  PRODUCT_NAME,
  REPAIR_COMMAND_NAME,
  RESET_SCOPE_TEXT,
  RETRY_TASK_ARGUMENT_HINT,
  RETRY_TASK_COMMAND_NAME,
  RETRY_TASK_COMMAND_TEXT,
  STOP_COMMAND_NAME,
  STOP_EVERY_RUN_TEXT,
  STOP_PLAN_ARGUMENT_HINT,
  STOP_PLAN_COMMAND_TEXT,
  STOP_PLAN_DESCRIPTION,
  STOP_PLAN_EXAMPLE_ARGUMENT,
  STOP_SCOPE_TEXT,
  SUMMARY_ARGUMENT_HINT,
  SUMMARY_COMMAND_NAME,
  WATCH_ARGUMENT_HINT,
  WATCH_COMMAND_TEXT,
  WATCH_STATUS_ARGUMENT,
  WATCH_STOP_ARGUMENT,
}

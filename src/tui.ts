/**
 * The TUI side of the makina plugin. It registers the plan/factory dashboard,
 * the per-role model pickers and model reset, the interactive stop command,
 * the composer's factory progress footer, and /makina-config: a short guided
 * editor (base branch, land strategy, concurrency) applied through the same
 * fail-closed config validation the factory uses. Only the dashboard's run
 * action spends model calls, by sending /makina-implement into the plan's
 * session; the pickers, stop command, footer and settings editor do not.
 */

import { Plugin } from "@opencode/plugin/tui"
import { setupTui } from "./opencode/tui.ts"

/** TUI entrypoint for guided settings and the plan/factory dashboard. */
export default Plugin.define({
  id: "makina.cli",
  setup: (context) => setupTui(context),
})

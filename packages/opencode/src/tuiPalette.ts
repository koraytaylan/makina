/** The theme tokens the run panel and the footer's band draw with, resolved once from the active theme. */

import type { Context as TuiContext } from "@opencode/plugin/tui/plugin"
import type { SidebarPalette } from "./taskStageDraw.ts"

/** The palette of the active theme. */
function sidebarPalette(context: TuiContext): SidebarPalette {
  const { theme } = context
  return {
    accent: theme.hue.accent[400],
    muted: theme.text.muted,
    success: theme.text.feedback.success.base,
    error: theme.text.feedback.error.base,
    warning: theme.text.feedback.warning.base,
    info: theme.text.feedback.info.base,
    text: theme.text.base,
  }
}

export { sidebarPalette }

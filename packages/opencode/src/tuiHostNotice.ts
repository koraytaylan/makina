/**
 * Shows the core's host notices in the OpenCode TUI: each notice published for the repository
 * the TUI is in, once, as a toast. Only notices written after the TUI started are shown, so an old
 * notice never reappears on startup.
 */

import { checkoutRoot } from "@makina/core/dashboard.ts"
import { appendDiagnostic } from "@makina/core/diagnostics.ts"
import { errorMessage } from "@makina/core/errorMessage.ts"
import { isFreshHostNotice, readHostNotice } from "@makina/core/hostNotice.ts"
import type { Context as TuiContext } from "@opencode/plugin/tui/plugin"
import { invokingLocation } from "./tuiCommand.ts"

/** How often the TUI checks the repository for a new notice. */
const HOST_NOTICE_INTERVAL_MS = 2000

/**
 * Poll for new host notices until the returned function runs. A read failure is a diagnostic,
 * logged once per distinct message, and polling continues.
 */
function registerHostNotices(context: TuiContext): () => void {
  const started = Date.now()
  let shown = 0
  let lastFailure = ""
  const poll = async (): Promise<void> => {
    const root = await checkoutRoot(invokingLocation(context).directory)
    const notice = await readHostNotice(root)
    if (notice !== undefined && isFreshHostNotice(notice, started, shown)) {
      shown = notice.at
      context.ui.toast.show({ message: notice.text, variant: "info" })
    }
  }
  const timer = setInterval(() => {
    poll().then(
      () => {
        lastFailure = ""
      },
      (error: unknown) => {
        const message = errorMessage(error)
        if (message !== lastFailure) {
          lastFailure = message
          appendDiagnostic(`host notice poll failed: ${message}`)
        }
      },
    )
  }, HOST_NOTICE_INTERVAL_MS)
  return () => clearInterval(timer)
}

export { registerHostNotices }

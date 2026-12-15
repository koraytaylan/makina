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
  const shownByRoot = new Map<string, number>()
  let lastFailure = ""
  let loading = false
  let disposed = false
  let cachedDir: string | undefined
  let cachedRoot: Promise<string> | undefined
  const resolvedRoot = (): Promise<string> => {
    const dir = invokingLocation(context).directory
    if (cachedRoot === undefined || dir !== cachedDir) {
      cachedDir = dir
      cachedRoot = checkoutRoot(dir).catch((cause: unknown) => {
        if (cachedDir === dir) {
          cachedRoot = undefined
        }
        throw cause
      })
    }
    return cachedRoot
  }
  const poll = async (): Promise<void> => {
    const root = await resolvedRoot()
    const notice = await readHostNotice(root)
    const shown = shownByRoot.get(root) ?? 0
    if (!disposed && notice !== undefined && isFreshHostNotice(notice, started, shown)) {
      shownByRoot.set(root, notice.at)
      context.ui.toast.show({ message: notice.text, variant: "info" })
    }
  }
  const timer = setInterval(() => {
    if (loading || disposed) {
      return
    }
    loading = true
    poll()
      .then(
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
      .finally(() => {
        loading = false
      })
  }, HOST_NOTICE_INTERVAL_MS)
  return () => {
    disposed = true
    clearInterval(timer)
  }
}

export { registerHostNotices }

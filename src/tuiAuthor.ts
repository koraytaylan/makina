import type { Context as TuiContext } from "@opencode/plugin/tui/plugin"

const AUTHOR_TITLE = "[makina] author plan "

/** Focus a dedicated session tab when the server plugin starts a plan author. */
export function registerPlanAuthorTab(context: TuiContext): () => void {
  return context.data.on("session.created", (event) => {
    const { sessionID, title, location } = event.data
    if (!title?.startsWith(AUTHOR_TITLE)) return

    const current = context.location ?? context.data.location.default()
    if (location.directory !== current.directory) return

    if (!context.ui.tabs.focus(sessionID)) {
      void context.ui.toast.show({
        title: "Plan authoring started",
        message: `Session ${sessionID} is running; session tabs are disabled, so open it from the session list.`,
        variant: "info",
      })
    }
  })
}

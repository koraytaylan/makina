import type { Context as TuiContext } from "@opencode/plugin/tui/plugin"
import { createComponent } from "solid-js"
import { FactoryProgress } from "./factoryProgressView.tsx"

/** Show a live task bar in the active session's composer footer. */
export function registerFactoryProgress(context: TuiContext): () => void {
  return context.ui.slot({
    append: "prompt.footer.status",
    render: (input) => createComponent(FactoryProgress, { context, sessionId: input.sessionID }),
  })
}

import type { Context as TuiContext } from "@opencode/plugin/tui/plugin"
import { createComponent } from "solid-js"
import { FactoryProgress } from "./factoryProgressView.tsx"

/** Register a live task bar in the active session's composer footer and return slot cleanup. */
export function registerFactoryProgress(context: TuiContext): () => void {
  return context.ui.slot({
    append: "prompt.footer.status",
    render: (input) =>
      createComponent(FactoryProgress, {
        context,
        get sessionId() {
          return input.sessionID
        },
      }),
  })
}

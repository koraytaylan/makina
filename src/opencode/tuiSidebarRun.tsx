/**
 * The Makina run sidebar for OpenCode: a `sidebar.content` slot that lists the live
 * runs' tasks the way the second host's dashboard pane draws them. The slot renders
 * only while at least one run may be live, so at rest the host's sidebar is untouched.
 * The host's own sidebar toggle shows and hides it; the plugin adds no key of its own,
 * so no plain letter is stolen from the prompt editor.
 */

import type { Context as TuiContext } from "@opencode/plugin/tui/plugin"
import { createComponent } from "solid-js"
import { RunSidebarView } from "./tuiSidebarView.tsx"

/** The host's own sidebar-toggle command, which the plugin's key dispatches. */
const SESSION_SIDEBAR_TOGGLE_COMMAND = "session.sidebar.toggle"

/** Register the run sidebar slot and its toggle key; returns both cleanups. */
export function registerRunSidebar(context: TuiContext): () => void {
  const unregisterSlot = context.ui.slot({
    append: "sidebar.content",
    render: ({ sessionID }) => createComponent(RunSidebarView, { context, sessionID }),
  })
  context.keymap.layer(() => ({
    mode: "global",
    commands: [
      {
        id: "makina.sidebar.toggle",
        title: "Toggle the sidebar with the Makina run view",
        // No automatic binding: a bare letter in a global layer is swallowed
        // before the prompt editor sees it, so plain `b` would never be typed.
        // The host's own `session.sidebar.toggle` stays the way to show the sidebar.
        palette: true,
        run: () => context.keymap.dispatch(SESSION_SIDEBAR_TOGGLE_COMMAND),
      },
    ],
  }))
  return () => {
    unregisterSlot()
  }
}

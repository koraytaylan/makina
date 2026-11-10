/**
 * The Makina run view for OpenCode, in the two places the host can show it. As a
 * `sidebar.content` slot it lists the live runs' tasks the way the second host's dashboard
 * pane draws them, and renders only while at least one run may be live, so at rest the
 * host's sidebar is untouched. The host fixes that sidebar at a narrow width no plugin can
 * change, so the same view is also offered as a `session.panel`, which the host opens at
 * half the terminal and lets the person drag wider. The view measures itself, so it fits
 * either. The host's own sidebar toggle shows and hides the sidebar; the plugin adds no key
 * of its own, so no plain letter is stolen from the prompt editor.
 */

import type { Context as TuiContext } from "@opencode/plugin/tui/plugin"
import { createComponent, Show } from "solid-js"
import { RunSidebarView } from "./tuiSidebarView.tsx"

/** The host's own sidebar-toggle command, which the plugin's key dispatches. */
const SESSION_SIDEBAR_TOGGLE_COMMAND = "session.sidebar.toggle"

/** The name the run view's session panel is opened and matched by. */
const RUN_PANEL_NAME = "makina.run"

/** What the panel says while no run may be live, since an empty panel would look broken. */
const RUN_PANEL_REST_MESSAGE = "No Makina run is live."

/** Open the run panel, or close it when it is already the open one. */
function toggleRunPanel(context: TuiContext): void {
  if (context.ui.panel.current()?.name === RUN_PANEL_NAME) {
    context.ui.panel.close()
    return
  }
  if (!context.ui.panel.open(RUN_PANEL_NAME)) {
    context.ui.toast.show({
      title: "Could not open the Makina run panel",
      message: "The session panel is only available inside a session.",
      variant: "warning",
    })
  }
}

/** Register the run sidebar slot, the run panel and their keymap commands; returns the cleanups. */
export function registerRunSidebar(context: TuiContext): () => void {
  const unregisterSlot = context.ui.slot({
    append: "sidebar.content",
    render: ({ sessionID }) => createComponent(RunSidebarView, { context, sessionID }),
  })
  const unregisterPanel = context.ui.slot({
    append: "session.panel",
    render: (panel) => (
      <Show when={panel.name === RUN_PANEL_NAME}>
        <scrollbox flexGrow={1} minHeight={0}>
          <RunSidebarView
            context={context}
            sessionID={panel.sessionID}
            restMessage={RUN_PANEL_REST_MESSAGE}
          />
        </scrollbox>
      </Show>
    ),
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
      {
        id: "makina.run.panel",
        title: "Toggle the wide Makina run panel",
        palette: true,
        run: () => toggleRunPanel(context),
      },
    ],
  }))
  return () => {
    unregisterSlot()
    unregisterPanel()
  }
}

/**
 * The Makina run view for OpenCode: the live runs' tasks, drawn in the wide `session.panel`
 * the host opens at half the terminal and lets the person drag wider. The panel opens by
 * itself when a run goes live and the footer's progress bar toggles it (`./runPanel.ts`);
 * while it is open the host shows it in place of the sidebar. The view measures itself, so
 * it fits whatever width the person leaves it. The plugin adds no key of its own, so no
 * plain letter is stolen from the prompt editor.
 */

import type { Context as TuiContext } from "@opencode/plugin/tui/plugin"
import { Show } from "solid-js"
import { RUN_PANEL_NAME, toggleRunPanel } from "./runPanel.ts"
import { RunSidebarView } from "./tuiSidebarView.tsx"

/** What the panel says while no run may be live, since an empty panel would look broken. */
const RUN_PANEL_REST_MESSAGE = "No Makina run is live."

/** Register the run panel and its palette command; returns the cleanup. */
export function registerRunSidebar(context: TuiContext): () => void {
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
        id: "makina.run.panel",
        title: "Toggle the wide Makina run panel",
        palette: true,
        run: () => toggleRunPanel(context),
      },
    ],
  }))
  return unregisterPanel
}

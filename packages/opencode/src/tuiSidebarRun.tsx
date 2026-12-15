/**
 * The Makina run view for OpenCode: the Now view of the checkout (the work under way, what waits
 * for a person and what is quiet), drawn in the wide `session.panel` the host opens at half the
 * terminal and lets the person drag wider. The panel opens by itself by one rule, when work starts
 * and when work starts needing a person, and the footer's progress bar toggles it (`./runPanel.ts`);
 * while it is open the host shows it in place of the sidebar. The view measures itself, so
 * it fits whatever width the person leaves it. Plain panel keys stay disabled while the prompt
 * holds focus and activate only when the run panel itself holds focus.
 */

import type { Context as TuiContext } from "@opencode/plugin/tui/plugin"
import { Show } from "solid-js"
import { RUN_PANEL_NAME, toggleRunPanel } from "./runPanel.ts"
import { RunSidebarView } from "./tuiSidebarView.tsx"

/** Register the run panel and its palette command; returns the cleanup. */
export function registerRunSidebar(context: TuiContext): () => void {
  const unregisterPanel = context.ui.slot({
    append: "session.panel",
    render: (panel) => (
      <Show when={panel.name === RUN_PANEL_NAME}>
        <scrollbox flexGrow={1} minHeight={0}>
          <RunSidebarView context={context} sessionID={panel.sessionID} focused={panel.focused} />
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

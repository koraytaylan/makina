/**
 * Opening and closing the wide Makina run panel, which the footer's progress bar, the
 * palette command and a live run's start all share. The host owns the panel's size and
 * focus; this owns only when the plugin asks for it to be open.
 */

import type { Context as TuiContext } from "@opencode/plugin/tui/plugin"
import { LIVE_RUN_STATES } from "../dashboardRun.ts"
import type { RunState } from "../dashboardTypes.ts"

/** The name the run view's session panel is opened and matched by. */
const RUN_PANEL_NAME = "makina.run"

/** The host's own command that returns keyboard focus to the session's prompt. */
const SESSION_PANE_FOCUS_COMMAND = "pane.focus.left"

/** Where the runs whose panel was already opened are remembered until the TUI exits. */
const OPENED_RUNS_STORAGE_KEY = "makina.run.panel.opened-runs"

/** The delay that lets the host finish mounting a panel before focus is handed back. */
const NEXT_TICK_MS = 0

/** Whether the run panel is the plugin's open panel. Reactive when read in a Solid computation. */
function runPanelIsOpen(context: TuiContext): boolean {
  return context.ui.panel.current()?.name === RUN_PANEL_NAME
}

/**
 * Ask the host to open the run panel and report whether it did. The host moves keyboard
 * focus into a panel it opens, so focus is handed straight back to the prompt: the panel
 * is for watching, and a run starting must not interrupt what is being typed.
 */
function openRunPanel(context: TuiContext): boolean {
  if (!context.ui.panel.open(RUN_PANEL_NAME)) {
    return false
  }
  setTimeout(() => context.keymap.dispatch(SESSION_PANE_FOCUS_COMMAND), NEXT_TICK_MS)
  return true
}

/** Open the run panel, or close it when it is already the open one; a refusal is toasted. */
function toggleRunPanel(context: TuiContext): void {
  if (runPanelIsOpen(context)) {
    context.ui.panel.close()
    return
  }
  if (!openRunPanel(context)) {
    context.ui.toast.show({
      title: "Could not open the Makina run panel",
      message: "The session panel is only available inside a session.",
      variant: "warning",
    })
  }
}

/**
 * Open the run panel the first time a run is seen live, so a running run is watched without
 * a command. A run is offered the panel once: closing it, or toggling it from the footer,
 * is never undone by the next poll. A run seen at rest is forgotten, so its next run is
 * offered it again. Another panel of the plugin that is already open, such as the
 * dashboard, is never replaced.
 */
function openRunPanelForLiveRun(
  context: TuiContext,
  run: { readonly slug: string; readonly phase: RunState },
): void {
  const [opened, updateOpened] = context.storage.memory<{ slugs: string[] }>(
    OPENED_RUNS_STORAGE_KEY,
    { initial: { slugs: [] } },
  )
  const offered = opened.slugs.includes(run.slug)
  if (!LIVE_RUN_STATES.has(run.phase)) {
    if (offered) {
      updateOpened((draft) => {
        draft.slugs = draft.slugs.filter((slug) => slug !== run.slug)
      })
    }
    return
  }
  if (offered) {
    return
  }
  updateOpened((draft) => {
    draft.slugs.push(run.slug)
  })
  if (context.ui.panel.current() === undefined) {
    openRunPanel(context)
  }
}

export { openRunPanel, openRunPanelForLiveRun, RUN_PANEL_NAME, runPanelIsOpen, toggleRunPanel }

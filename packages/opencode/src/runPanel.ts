/**
 * Opening and closing the wide Makina run panel, which the footer's progress bar, the
 * palette command and a live run's start all share. The host owns the panel's size and
 * focus; this owns only when the plugin asks for it to be open.
 */

import { LIVE_RUN_STATES } from "@makina/core/dashboardRun.ts"
import type { RunState } from "@makina/core/dashboardTypes.ts"
import { SESSION_ID_FIELD } from "@makina/core/externalKeys.ts"
import type { Context as TuiContext } from "@opencode/plugin/tui/plugin"

/** The name the run view's session panel is opened and matched by. */
const RUN_PANEL_NAME = "makina.run"

/**
 * The run states the panel is open for: a live run, and a plan whose automatic repair or
 * admission holds its run between two runs, which the panel shows as it shows the run itself.
 */
const PANEL_RUN_STATES: ReadonlySet<RunState> = new Set([
  ...LIVE_RUN_STATES,
  "repairing",
  "starting",
])

/** The host's own command that returns keyboard focus to the session's prompt. */
const SESSION_PANE_FOCUS_COMMAND = "pane.focus.left"

/** Where the runs whose panel was already opened are remembered until the TUI exits. */
const OPENED_RUNS_STORAGE_KEY = "makina.run.panel.opened-runs"

/** Where the blocks of work that is not a run, whose panel was already opened, are remembered until the TUI exits. */
const OPENED_BLOCKS_STORAGE_KEY = "makina.run.panel.opened-blocks"

/** Where the sessions whose person wants the run panel open are remembered until the TUI exits. */
const KEPT_SESSIONS_STORAGE_KEY = "makina.run.panel.kept-sessions"

/** The delay that lets the host finish mounting a panel before focus is handed back. */
const NEXT_TICK_MS = 0

/** Whether the run panel is the plugin's open panel. Reactive when read in a Solid computation. */
function runPanelIsOpen(context: TuiContext): boolean {
  return context.ui.panel.current()?.name === RUN_PANEL_NAME
}

/** The session the TUI is showing, when it is showing one. */
function routeSessionId(context: TuiContext): string | undefined {
  const route = context.ui.router.current()
  if (route.type === "session") {
    return route[SESSION_ID_FIELD]
  }
  return undefined
}

/** Remember, or forget, that the person wants the run panel open in a session. */
function keepRunPanel(context: TuiContext, sessionId: string, kept: boolean): void {
  const [sessions, updateSessions] = context.storage.memory<{ ids: string[] }>(
    KEPT_SESSIONS_STORAGE_KEY,
    { initial: { ids: [] } },
  )
  if (sessions.ids.includes(sessionId) === kept) {
    return
  }
  updateSessions((draft) => {
    if (kept) {
      draft.ids.push(sessionId)
    } else {
      draft.ids = draft.ids.filter((id) => id !== sessionId)
    }
  })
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
  const sessionId = routeSessionId(context)
  if (sessionId !== undefined) {
    keepRunPanel(context, sessionId, true)
  }
  setTimeout(() => context.keymap.dispatch(SESSION_PANE_FOCUS_COMMAND), NEXT_TICK_MS)
  return true
}

/** Open the run panel, or close it when it is already the open one; a refusal is toasted. */
function toggleRunPanel(context: TuiContext): void {
  if (runPanelIsOpen(context)) {
    const sessionId = context.ui.panel.current()?.[SESSION_ID_FIELD]
    if (sessionId !== undefined) {
      keepRunPanel(context, sessionId, false)
    }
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
  sessionId: string,
  run: { readonly slug: string; readonly phase: RunState },
): void {
  const [opened, updateOpened] = context.storage.memory<{ slugs: string[] }>(
    OPENED_RUNS_STORAGE_KEY,
    { initial: { slugs: [] } },
  )
  const offered = opened.slugs.includes(run.slug)
  if (!PANEL_RUN_STATES.has(run.phase)) {
    keepRunPanel(context, sessionId, false)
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

/**
 * Open the run panel the first time work that is not a run is seen under way (a reading, a planning),
 * once for each block, as a run is offered it once. Only a block at work opens it: one that waits for a
 * person was left by an earlier session and would reopen the panel at every start. A block no longer
 * under way is forgotten, so its next work is offered the panel again; another open panel is never replaced.
 */
function openRunPanelForWork(
  context: TuiContext,
  blocks: readonly { readonly id: string; readonly state: string }[],
): void {
  const [opened, updateOpened] = context.storage.memory<{ ids: string[] }>(
    OPENED_BLOCKS_STORAGE_KEY,
    { initial: { ids: [] } },
  )
  const working = blocks.filter((block) => block.state === "working").map((block) => block.id)
  const fresh = working.filter((id) => !opened.ids.includes(id))
  if (fresh.length === 0 && opened.ids.every((id) => working.includes(id))) {
    return
  }
  updateOpened((draft) => {
    draft.ids = [...working]
  })
  if (fresh.length > 0 && context.ui.panel.current() === undefined) {
    openRunPanel(context)
  }
}

/**
 * Open the run panel again when a session is shown again with its run live. The host closes
 * any open panel the moment the TUI leaves the panel's session, such as into a subagent's
 * session, and offering the panel once per run would leave it closed on the way back. Only a
 * session whose person left the panel open is restored, and never over another open panel.
 */
function restoreRunPanel(
  context: TuiContext,
  sessionId: string,
  run: { readonly phase: RunState },
): void {
  const [sessions] = context.storage.memory<{ ids: string[] }>(KEPT_SESSIONS_STORAGE_KEY, {
    initial: { ids: [] },
  })
  if (
    PANEL_RUN_STATES.has(run.phase) &&
    sessions.ids.includes(sessionId) &&
    routeSessionId(context) === sessionId &&
    context.ui.panel.current() === undefined
  ) {
    openRunPanel(context)
  }
}

/**
 * Record that the run panel closed while its session was still shown, which only the person
 * does (the host's close key, or the footer bar), so the panel stays closed when
 * the session is shown again. A close after the TUI left the session is the host's own. The
 * host closes the panel as it leaves the session, possibly before its route has moved on, so
 * the route is read one tick later, once that navigation has settled.
 */
function forgetRunPanelClosedInSession(context: TuiContext, sessionId: string): void {
  setTimeout(() => {
    if (routeSessionId(context) === sessionId) {
      keepRunPanel(context, sessionId, false)
    }
  }, NEXT_TICK_MS)
}

export {
  forgetRunPanelClosedInSession,
  openRunPanelForLiveRun,
  openRunPanelForWork,
  RUN_PANEL_NAME,
  restoreRunPanel,
  runPanelIsOpen,
  toggleRunPanel,
}

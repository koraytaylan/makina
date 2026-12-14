/**
 * Opening and closing the wide Makina run panel, which the footer's progress bar, the palette command
 * and the footer's look at the Now view all share. The host owns the panel's size and focus; this owns
 * only when the plugin asks for it to be open. The panel opens by itself by one rule, the core's
 * (`openDecision`): at each look at the view, once for each reason the view gives that was not given
 * at the look before. Work starting is a reason, and so is work starting to need a person; at the TUI's
 * first look only work is, so what an earlier session left waiting does not open the panel at every
 * start. A panel the person closed stays closed while its reason stays.
 */

import { LIVE_RUN_STATES } from "@makina/core/dashboardRun.ts"
import type { RunState } from "@makina/core/dashboardTypes.ts"
import { SESSION_ID_FIELD } from "@makina/core/externalKeys.ts"
import { type OpenMemory, openDecision } from "@makina/core/nowViewOpen.ts"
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

/** Where the reasons the last look at the Now view gave are remembered until the TUI exits. */
const OPEN_LOOK_STORAGE_KEY = "makina.run.panel.open-look"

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
 * Apply the opening rule to a look at the Now view whose `opens` are given: open the run panel when
 * the rule says so and no panel of the plugin is open, which is never replaced, such as the dashboard.
 * The reasons are remembered whether or not the panel opened, so a reason that found another panel open
 * does not open the run panel later.
 */
function openRunPanelAtLook(
  context: TuiContext,
  opens: readonly string[],
  options: { readonly scope?: string; readonly incomplete?: boolean } = {},
): void {
  let key = OPEN_LOOK_STORAGE_KEY
  if (options.scope !== undefined) {
    key = `${OPEN_LOOK_STORAGE_KEY}:${options.scope}`
  }
  const [look, updateLook] = context.storage.memory<{ memory: OpenMemory | undefined }>(key, {
    initial: { memory: undefined },
  })
  const decision = openDecision(look.memory, opens, { incomplete: options.incomplete })
  updateLook((draft) => {
    draft.memory = decision.memory
  })
  if (decision.open && context.ui.panel.current() === undefined) {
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
  openRunPanelAtLook,
  RUN_PANEL_NAME,
  restoreRunPanel,
  routeSessionId,
  runPanelIsOpen,
  toggleRunPanel,
}

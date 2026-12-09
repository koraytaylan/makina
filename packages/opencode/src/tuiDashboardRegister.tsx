import { SUMMARY_COMMAND_NAME } from "@makina/core/commandText.ts"
import { checkoutRoot } from "@makina/core/dashboard.ts"
import { SESSION_ID_FIELD } from "@makina/core/externalKeys.ts"
import type { Context as TuiContext } from "@opencode/plugin/tui/plugin"
import { Show } from "solid-js"
import { invokingLocation, registerMakinaCommands } from "./tuiCommand.ts"
import { DashboardPanel } from "./tuiDashboard.tsx"
import { DASHBOARD_OPEN_COMMAND_ID } from "./tuiDashboardFocus.ts"
import { selectedModelRef, showModelRequiredToast } from "./tuiModel.ts"

/** Register the dashboard panel and command; return panel-slot cleanup, not session deletion. */
function registerMakinaDashboard(context: TuiContext): () => void {
  const panelName = "makina-dashboard"
  const [dashboardSessions, saveDashboardSessions] = context.storage.store<{
    byRoot: Record<string, string>
  }>("makina.dashboard.sessions.v1", {
    initial: { byRoot: {} },
  })
  const unregister = context.ui.slot({
    append: "session.panel",
    render: (panel) => (
      <Show when={panel.name === panelName}>
        <DashboardPanel
          sessionID={panel.sessionID}
          panelWidth={panel.width}
          focused={panel.focused}
          onClose={() => {
            panel.close()
            if (context.ui.tabs.enabled()) {
              context.ui.tabs.close(panel.sessionID)
            }
          }}
          context={context}
        />
      </Show>
    ),
  })
  registerMakinaCommands(context, [
    {
      id: DASHBOARD_OPEN_COMMAND_ID,
      title: "Open Makina dashboard",
      slash: SUMMARY_COMMAND_NAME,
      failureTitle: "Could not open Makina",
      run: (current) =>
        openDashboardTab(current, panelName, dashboardSessions, saveDashboardSessions),
    },
  ])
  return unregister
}

/** Reuse a repository's tagged dashboard session before creating one and persist its identity. */
async function openDashboardTab(
  context: TuiContext,
  panelName: string,
  dashboardSessions: { byRoot: Record<string, string> },
  saveDashboardSessions: (
    mutation: (draft: { byRoot: Record<string, string> }) => void,
  ) => Promise<void>,
): Promise<void> {
  const invoking = invokingLocation(context)
  const location = { ...invoking, directory: await checkoutRoot(invoking.directory) }
  let session = findActiveDashboardSession(context, location.directory)
  if (!session) {
    session = await findStoredDashboardSession(
      context,
      location.directory,
      dashboardSessions.byRoot[location.directory],
    )
  }
  if (!session) {
    session = await createDashboardSession(context, location)
    if (!session) {
      return
    }
  }
  await saveDashboardSessions((draft) => {
    draft.byRoot[location.directory] = session.id
  })

  if (context.ui.tabs.enabled()) {
    context.ui.tabs.open(session.id)
    context.ui.tabs.focus(session.id)
  } else {
    context.ui.router.navigate({ type: "session", [SESSION_ID_FIELD]: session.id })
  }

  showDashboardPanel(context, panelName, session.id)
}

/** Session metadata key that tags the one Makina dashboard session of a directory. */
const DASHBOARD_SESSION_METADATA_KEY = "makina.dashboard"

/** Whether a session is a Makina dashboard session bound to `directory`. */
function isDashboardSession(
  session: { location: { directory: string }; metadata?: Record<string, unknown> } | undefined,
  directory: string,
): boolean {
  return (
    session?.location.directory === directory &&
    session.metadata?.[DASHBOARD_SESSION_METADATA_KEY] === true
  )
}

function findActiveDashboardSession(context: TuiContext, directory: string) {
  return context.data.session
    .list()
    .find((candidate) => !candidate.parentID && isDashboardSession(candidate, directory))
}

async function findStoredDashboardSession(
  context: TuiContext,
  directory: string,
  storedId: string | undefined,
) {
  if (!storedId) {
    return
  }
  const session = await context.client.session
    .get({ [SESSION_ID_FIELD]: storedId })
    .catch(() => undefined)
  if (isDashboardSession(session, directory)) {
    return session
  }
}

/**
 * Create the tagged dashboard session pinned to the selected model, or refuse
 * without one. A creation failure propagates to the command's own failure
 * toast ("Could not open Makina") rather than being reported twice.
 */
function createDashboardSession(context: TuiContext, location: { directory: string }) {
  const model = selectedModelRef(context)
  if (!model) {
    showModelRequiredToast(
      context,
      "Makina refuses to create a dashboard session without a selected model.",
    )
    return Promise.resolve(undefined)
  }
  return context.client.session.create({
    title: "Makina",
    location,
    metadata: { [DASHBOARD_SESSION_METADATA_KEY]: true },
    model,
  })
}

function showDashboardPanel(context: TuiContext, panelName: string, sessionId: string): void {
  const activePanel = context.ui.panel.current()
  if (activePanel?.name === panelName && activePanel.sessionID === sessionId) {
    return
  }
  if (!context.ui.panel.open(panelName, { presentation: "fullscreen" })) {
    context.ui.toast.show({
      title: "Could not open Makina",
      message: "The session panel is unavailable in this view.",
      variant: "warning",
    })
  }
}

export { registerMakinaDashboard }

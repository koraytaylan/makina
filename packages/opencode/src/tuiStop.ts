import { STOP_COMMAND_NAME } from "@makina/core/commandText.ts"
import { plainFailureCause } from "@makina/core/errorMessage.ts"
import { SESSION_ID_FIELD } from "@makina/core/externalKeys.ts"
import { tryRepositoryRoot } from "@makina/core/gitRepository.ts"
import { MODE_LABELS } from "@makina/core/modeControl.ts"
import { sessionLabel, stopMessage, stopOutcome, stopTitle } from "@makina/core/stopControl.ts"
import {
  approvalMarkers,
  failedMarker,
  liveFactoryPlans,
  markerTargetEnded,
  modeMarkers,
  operationMarkers,
  runMarker,
  type StopMarker,
  type StopPlan,
  type UnresolvedFamily,
  unresolvedFamilies,
} from "@makina/core/stopTargets.ts"
import type { Context as TuiContext } from "@opencode/plugin/tui/plugin"
import { invokingLocation, registerMakinaCommands } from "./tuiCommand.ts"

/**
 * TUI-only kill switch: confirm, then immediately interrupt the running
 * sessions of the current session family plus the families that own live
 * Makina runs in this repository, after writing the stop markers of those runs
 * and of any plan approval proving in the background. Unrelated sessions are
 * never interrupted.
 */
function registerStopCommand(context: TuiContext): void {
  registerMakinaCommands(context, [
    {
      id: "makina.stop",
      title: "Makina stop relevant sessions and runs",
      slash: STOP_COMMAND_NAME,
      failureTitle: "Makina stop failed",
      run: runStop,
    },
  ])
}

async function runStop(context: TuiContext): Promise<void> {
  const location = await stopRoot(context)
  const shown = await readStopTargets(context, location)
  const { sessions, markers } = shown
  if (sessions.length === 0 && markers.length === 0) {
    context.ui.toast.show({
      message: "Nothing relevant is running; no sessions or Makina runs were stopped",
      variant: "info",
    })
    return
  }
  const confirmed = await context.ui.dialog.confirm({
    title: stopTitle({
      sessions: sessions.length,
      runs: shown.runs,
      approvals: shown.approvals,
      modes: shown.modes,
    }),
    message: stopMessage(sessions, markers),
    label: { confirm: "Stop immediately", cancel: "Cancel" },
  })
  if (!confirmed) {
    context.ui.toast.show({ message: "Cancelled — nothing was stopped", variant: "info" })
    return
  }
  const live = await readStopTargets(context, location)
  context.ui.toast.show(
    await settleStop(
      context,
      unionBy(live.markers, markers, (marker) => marker.label),
      unionBy(live.sessions, sessions, (session) => session.id),
      unionBy(live.unresolved, shown.unresolved, (family) => family.label),
    ),
  )
}

/** The stop targets one read finds: the markers to write, the relevant running sessions, and the families that could not be expanded. */
interface StopTargets {
  markers: StopMarker[]
  sessions: { id: string; title?: string }[]
  unresolved: UnresolvedFamily[]
  runs: number
  approvals: number
  modes: string[]
}

/**
 * Read the live runs, plan approvals, modes and relevant running sessions of
 * `location`. The kill switch reads them before its confirmation, to name them,
 * and again after it, so work that started while the dialog was open is stopped
 * too.
 */
async function readStopTargets(
  context: TuiContext,
  { root, probeError }: { root?: string; probeError?: string },
): Promise<StopTargets> {
  const unresolvedRoot = (label: string): StopMarker[] => {
    if (probeError === undefined) {
      return []
    }
    return [failedMarker(label, "repository unresolved", probeError)]
  }
  let choice: { plans: StopPlan[]; markers: StopMarker[] }
  if (root) {
    choice = await liveFactoryPlans(root)
  } else {
    choice = { plans: [], markers: unresolvedRoot("Makina runs") }
  }
  const { plans, markers: listingMarkers } = choice
  const relevant = relevantSessionIds(context, plans)
  const unresolved = [...unresolvedFamilies(plans), ...relevant.unresolved]
  let choice2: StopMarker[]
  if (root) {
    choice2 = plans.map((plan) => runMarker(root, plan, relevant.unresolved))
  } else {
    choice2 = []
  }
  const runMarkers = [...choice2, ...listingMarkers]
  let approvals: StopMarker[]
  if (root) {
    approvals = await approvalMarkers(root)
  } else {
    approvals = unresolvedRoot("plan approvals")
  }
  let modes: StopMarker[]
  if (root) {
    modes = await modeMarkers(root)
  } else {
    modes = Object.values(MODE_LABELS).flatMap(unresolvedRoot)
  }
  let operations: StopMarker[] = []
  if (root) {
    operations = await operationMarkers(root, plans)
  }
  const sessions = context.data.session
    .list()
    .filter((session) => relevant.ids.has(session.id))
    .filter((session) => context.data.session.status(session.id) === "running")
  return {
    markers: [...runMarkers, ...operations, ...approvals, ...modes],
    sessions,
    unresolved,
    runs: runMarkers.length,
    approvals: approvals.length,
    modes: [...operations, ...modes].map((marker) => marker.label),
  }
}

/** `live` followed by each of `confirmed` whose key `live` lacks: the targets read now win over those read before the dialog. */
function unionBy<T>(live: readonly T[], confirmed: readonly T[], key: (item: T) => string): T[] {
  const liveKeys = new Set(live.map(key))
  return [...live, ...confirmed.filter((item) => !liveKeys.has(key(item)))]
}

/**
 * Write every stop marker, then interrupt every session, then re-probe each
 * rejected marker's target, and build the outcome from those results.
 */
async function settleStop(
  context: TuiContext,
  markers: readonly StopMarker[],
  sessions: readonly { id: string; title?: string }[],
  unresolved: readonly UnresolvedFamily[],
): Promise<ReturnType<typeof stopOutcome>> {
  // Write Makina stop markers first so the factory records a stopped run instead
  // of interpreting the interrupted role turn as a retryable failure.
  const markerResults = await Promise.allSettled(markers.map((marker) => marker.request()))
  const interruptResults = await Promise.allSettled(
    sessions.map((session) =>
      context.client.session.interrupt({ [SESSION_ID_FIELD]: session.id, resume: false }),
    ),
  )
  const ended = await Promise.all(
    markers.map((marker, index) => markerTargetEnded(marker, markerResults[index])),
  )
  return stopOutcome(
    markers.map((marker, index) => {
      let choice4: Partial<{ ended: true }>
      if (ended[index]) {
        choice4 = { ended: true }
      } else {
        choice4 = {}
      }
      return {
        label: marker.label,
        result: markerResults[index],
        ...choice4,
      }
    }),
    sessions.map((session, index) => ({
      label: sessionLabel(session),
      result: interruptResults[index],
    })),
    unresolved,
  )
}

/**
 * Current session family plus the families that own this repository's live
 * Makina runs, as resolved from each run's checkpoint when it was probed. A
 * family the host cannot expand still contributes its root session, and is
 * recorded as unresolved (labelled by the run slug, or "current session") so
 * the confirmation and outcome name the sessions that could not be identified.
 */
function relevantSessionIds(
  context: TuiContext,
  plans: readonly StopPlan[],
): { ids: Set<string>; unresolved: UnresolvedFamily[] } {
  const ids = new Set<string>()
  const unresolved: UnresolvedFamily[] = []
  const addFamily = (sessionId: string | undefined, label: string): void => {
    if (!sessionId) {
      return
    }
    try {
      for (const id of context.data.session.family(sessionId)) {
        ids.add(id)
      }
    } catch (error) {
      ids.add(sessionId)
      unresolved.push({ label, cause: plainFailureCause(error) })
    }
  }
  const route = context.ui.router.current()
  let choice5: string | undefined
  if (route.type === "session") {
    choice5 = route.sessionID
  } else {
    choice5 = undefined
  }
  addFamily(choice5, "current session")
  for (const plan of plans) {
    addFamily(plan.invokingSessionID, plan.slug)
  }
  return { ids, unresolved }
}

/**
 * The repository whose Makina runs are stoppable. An undefined root still lets
 * sessions be stopped: a directory outside any repository has no runs, while a
 * probe that rejects (a deleted invoking directory, a missing `git`) records
 * its cause so possibly live runs are reported instead of aborting the stop.
 */
async function stopRoot(context: TuiContext): Promise<{ root?: string; probeError?: string }> {
  try {
    const root = await tryRepositoryRoot(invokingLocation(context).directory)
    if (root === undefined) {
      return {}
    }
    return { root }
  } catch (error) {
    return { probeError: plainFailureCause(error) }
  }
}

export { registerStopCommand }

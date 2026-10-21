import type { Context as TuiContext } from "@opencode/plugin/tui/plugin"
import { liveApprovals, requestApprovalStop } from "./approvalControl.ts"
import { factoryStateSlugs, loadCheckpoint, requestStop, runLockIsLive } from "./checkpoint.ts"
import { errorMessage } from "./errorMessage.ts"
import { tryRepositoryRoot } from "./git.ts"
import { invokingLocation, makinaCommand } from "./tuiCommand.ts"

const MAX_LISTED_SESSIONS = 20

/**
 * TUI-only kill switch: confirm, then immediately interrupt the running
 * sessions of the current session family plus the families that own live
 * Makina runs in this repository, after writing the stop markers of those runs
 * and of any plan approval proving in the background. Unrelated sessions are
 * never interrupted.
 */
export function registerStopCommand(context: TuiContext): void {
  context.keymap.layer(() => ({
    mode: "global",
    commands: [
      makinaCommand(context, {
        id: "makina.stop",
        title: "Makina stop relevant sessions and runs",
        slash: "makina-stop",
        failureTitle: "Makina stop failed",
        run: runStop,
      }),
    ],
  }))
}

async function runStop(context: TuiContext): Promise<void> {
  const { root, probeError } = await stopRoot(context)
  const unresolvedRoot =
    probeError === undefined
      ? []
      : [
          failedMarker(
            "Makina runs",
            "repository unresolved",
            probeError,
            "Makina repository unresolved",
          ),
        ]
  const { plans, markers: listingMarkers } = root
    ? await liveFactoryPlans(root)
    : { plans: [], markers: unresolvedRoot }
  const relevant = relevantSessionIDs(context, plans)
  const unresolved = [...unresolvedFamilies(plans), ...relevant.unresolved]
  const runMarkers = [
    ...(root ? plans.map((plan) => runMarker(root, plan, relevant.unresolved)) : []),
    ...listingMarkers,
  ]
  const approvals = root ? await approvalMarkers(root) : []
  const markers = [...runMarkers, ...approvals]
  const sessions = context.data.session
    .list()
    .filter((session) => relevant.ids.has(session.id))
    .filter((session) => context.data.session.status(session.id) === "running")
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
      runs: runMarkers.length,
      approvals: approvals.length,
    }),
    message: stopMessage(sessions, markers),
    label: { confirm: "Stop immediately", cancel: "Cancel" },
  })
  if (!confirmed) {
    context.ui.toast.show({ message: "Cancelled — nothing was stopped", variant: "info" })
    return
  }
  context.ui.toast.show(await settleStop(context, markers, sessions, unresolved))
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
      context.client.session.interrupt({ sessionID: session.id, resume: false }),
    ),
  )
  const ended = await Promise.all(
    markers.map((marker, index) => markerTargetEnded(marker, markerResults[index])),
  )
  return stopOutcome(
    markers.map((marker, index) => ({
      label: marker.label,
      result: markerResults[index],
      ...(ended[index] ? { ended: true } : {}),
    })),
    sessions.map((session, index) => ({
      label: sessionLabel(session),
      result: interruptResults[index],
    })),
    unresolved,
  )
}

/**
 * One stop operation paired with its settled result; a missing result never
 * counts as success. `ended` records that a rejected request's target was
 * re-probed afterwards and proven to be no longer running.
 */
interface StopOperation {
  label: string
  result: PromiseSettledResult<unknown> | undefined
  ended?: boolean
}

/**
 * Whether a rejected marker's target ended while the confirmation was open:
 * only an explicit re-probe that proves the run or approval is no longer live
 * counts, so an indeterminate probe, a probe failure or a fulfilled request
 * never hides a failed stop.
 */
async function markerTargetEnded(
  marker: StopMarker,
  result: PromiseSettledResult<unknown> | undefined,
): Promise<boolean> {
  if (result?.status !== "rejected" || !marker.ended) return false
  return await marker.ended().catch(() => false)
}

/** A live run whose owning session family could not be resolved, so its sessions were not interrupted. */
interface UnresolvedFamily {
  label: string
  cause: string
}

/**
 * Build the completion toast from per-operation results so it names exactly
 * which runs were asked to stop and which markers or interrupts failed, and
 * why; the title and variant reflect whether everything, something or nothing
 * succeeded. A rejected marker whose target was proven to have ended is named
 * as already finished and counts as neither a success nor a failure, because
 * nothing is left running. Every unresolved run family counts as a failure
 * because its role sessions could not be identified and interrupted.
 */
export function stopOutcome(
  markers: readonly StopOperation[],
  interrupts: readonly StopOperation[],
  unresolved: readonly UnresolvedFamily[] = [],
): { title: string; message: string; variant: "success" | "error" } {
  const requested = markers.filter((marker) => marker.result?.status === "fulfilled")
  const finished = markers.filter(
    (marker) => marker.result?.status === "rejected" && marker.ended === true,
  )
  const failedMarkers = markers.filter(
    (marker) => marker.result?.status !== "fulfilled" && !finished.includes(marker),
  )
  const stopped = interrupts.filter((session) => session.result?.status === "fulfilled")
  const failedInterrupts = interrupts.filter((session) => session.result?.status !== "fulfilled")
  const parts = [`${stopped.length} session(s) interrupted immediately`]
  if (requested.length > 0) {
    parts.push(`stop requested for ${requested.map((marker) => marker.label).join(", ")}`)
  }
  if (finished.length > 0) {
    parts.push(`already finished: ${finished.map((marker) => marker.label).join(", ")}`)
  }
  for (const marker of failedMarkers) {
    parts.push(`stop marker failed for ${marker.label}: ${failureReason(marker.result)}`)
  }
  for (const session of failedInterrupts) {
    parts.push(`interrupt failed for ${session.label}: ${failureReason(session.result)}`)
  }
  for (const family of unresolved) {
    parts.push(`session family unresolved for ${family.label}: ${family.cause}`)
  }
  const failures = failedMarkers.length + failedInterrupts.length + unresolved.length
  const successes = requested.length + stopped.length
  return {
    title: stopOutcomeTitle(successes, failures),
    message: parts.join("; "),
    variant: failures > 0 ? "error" : "success",
  }
}

function stopOutcomeTitle(successes: number, failures: number): string {
  if (failures === 0) {
    return "Makina stopped"
  }
  return successes === 0 ? "Makina stop failed" : "Makina partially stopped"
}

function failureReason(result: PromiseSettledResult<unknown> | undefined): string {
  return result?.status === "rejected" ? errorMessage(result.reason) : "no result was reported"
}

function sessionLabel(session: { id: string; title?: string }): string {
  const title = session.title?.trim()
  return title ? `${title} (${session.id})` : session.id
}

/**
 * Current session family plus the families that own this repository's live
 * Makina runs, as resolved from each run's checkpoint when it was probed. A
 * family the host cannot expand still contributes its root session, and is
 * recorded as unresolved (labelled by the run slug, or "current session") so
 * the confirmation and outcome name the sessions that could not be identified.
 */
function relevantSessionIDs(
  context: TuiContext,
  plans: readonly StopPlan[],
): { ids: Set<string>; unresolved: UnresolvedFamily[] } {
  const ids = new Set<string>()
  const unresolved: UnresolvedFamily[] = []
  const addFamily = (sessionId: string | undefined, label: string): void => {
    if (!sessionId) return
    try {
      for (const id of context.data.session.family(sessionId)) ids.add(id)
    } catch (error) {
      ids.add(sessionId)
      unresolved.push({ label, cause: errorMessage(error) })
    }
  }
  const route = context.ui.router.current()
  addFamily(route.type === "session" ? route.sessionID : undefined, "current session")
  for (const plan of plans) addFamily(plan.invokingSessionID, plan.slug)
  return { ids, unresolved }
}

function unresolvedFamilies(plans: readonly StopPlan[]): UnresolvedFamily[] {
  return plans.flatMap((plan) =>
    plan.familyError === undefined ? [] : [{ label: plan.slug, cause: plan.familyError }],
  )
}

/**
 * Confirm title naming every non-empty scope the kill switch will stop: the
 * relevant running sessions, the Makina runs (including an unlistable run
 * state) and the plan approvals proving in the background (including an
 * unreadable approval registry), so no stopped category is hidden behind
 * another's count.
 */
export function stopTitle(counts: { sessions: number; runs: number; approvals: number }): string {
  const parts = [
    counts.sessions > 0 ? `${counts.sessions} relevant running session(s)` : undefined,
    counts.runs > 0 ? `${counts.runs} Makina run(s)` : undefined,
    counts.approvals > 0 ? `${counts.approvals} plan approval(s)` : undefined,
  ].filter((part) => part !== undefined)
  const last = parts.pop()
  return parts.length === 0 ? `Stop ${last}?` : `Stop ${parts.join(", ")} and ${last}?`
}

function stopMessage(
  sessions: readonly { id: string; title?: string }[],
  markers: readonly StopMarker[],
): string {
  const markerLine = `Makina stop markers will be written for: ${markers.map((marker) => marker.detail).join(", ")}`
  if (sessions.length === 0) {
    return markerLine
  }
  const listed = sessions
    .slice(0, MAX_LISTED_SESSIONS)
    .map((session) => `- ${sessionLabel(session)}`)
  const remaining = sessions.length - listed.length
  const lines = [
    `These ${sessions.length} relevant running session(s) will be stopped immediately:`,
    ...listed,
    ...(remaining > 0 ? [`- and ${remaining} more`] : []),
    ...(markers.length > 0 ? ["", markerLine] : []),
  ]
  return lines.join("\n")
}

/**
 * One stop marker the kill switch writes: its outcome label, confirmation
 * detail and write, plus an optional re-probe resolving true only when the
 * target is proven to be no longer running.
 */
interface StopMarker {
  label: string
  detail: string
  request: () => Promise<void>
  ended?: () => Promise<boolean>
}

/**
 * The stop marker for one live run; its detail names an unverified lock and an
 * unreadable checkpoint or unexpandable session family, if any.
 */
function runMarker(
  root: string,
  plan: StopPlan,
  unexpanded: readonly UnresolvedFamily[],
): StopMarker {
  const familyCauses = [
    ...(plan.familyError === undefined ? [] : [plan.familyError]),
    ...unexpanded.filter((family) => family.label === plan.slug).map((family) => family.cause),
  ]
  return {
    label: plan.slug,
    detail: familyCauses.reduce(familyDetail, lockDetail(plan.slug, plan.lockError)),
    request: () => requestStop(root, plan.slug, "kill-switch"),
    ended: async () => !(await runLockIsLive(root, plan.slug)),
  }
}

/**
 * Markers for plan approvals proving in the background. An approval registry
 * that cannot be listed becomes one marker whose write fails with that cause,
 * so the failure is named in the outcome instead of silently skipped.
 */
async function approvalMarkers(root: string): Promise<StopMarker[]> {
  try {
    return (await liveApprovals(root)).map((approval) => {
      const label = `plan approval ${approval.token}`
      return {
        label,
        detail: lockDetail(label, approval.lockError),
        request: () => requestApprovalStop(root, approval.token),
        ended: async () =>
          !(await liveApprovals(root)).some((live) => live.token === approval.token),
      }
    })
  } catch (error) {
    return [
      failedMarker(
        "plan approvals",
        "registry unreadable",
        errorMessage(error),
        "approval registry unreadable",
      ),
    ]
  }
}

function lockDetail(label: string, lockError: string | undefined): string {
  return lockError === undefined ? label : `${label} (lock unverified: ${lockError})`
}

function familyDetail(detail: string, familyError: string): string {
  return `${detail} (session family unresolved: ${familyError})`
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
    return root === undefined ? {} : { root }
  } catch (error) {
    return { probeError: errorMessage(error) }
  }
}

/**
 * The marker standing in for stop targets that could not be enumerated: its
 * detail names `label` with the `condition` and `cause`, and its write always
 * fails with `failure` and the cause, so the outcome names what the kill
 * switch could not stop and never counts it as stopped or as nothing running.
 */
function failedMarker(
  label: string,
  condition: string,
  cause: string,
  failure: string,
): StopMarker {
  return {
    label,
    detail: `${label} (${condition}: ${cause})`,
    request: () => Promise.reject(new Error(`${failure}: ${cause}`)),
  }
}

/**
 * A Makina run the kill switch targets. `lockError` records why its lock could
 * not be judged; such a run is still treated as possibly live.
 * `invokingSessionID` names the session family that owns the run, and
 * `familyError` records why its checkpoint could not be read, in which case
 * the run's role sessions cannot be identified for interruption.
 */
interface StopPlan {
  slug: string
  lockError?: string
  invokingSessionID?: string
  familyError?: string
}

/**
 * Runs whose lock is live or cannot be judged. Each lock is probed on its own,
 * and a probe failure (corrupt, ownerless or unreadable lock) fails toward
 * stopping, so one bad lock can never keep the kill switch from interrupting
 * the remaining sessions and runs. A missing state directory means no runs; a
 * state directory that cannot be listed becomes one marker whose write fails
 * with that cause, so possibly live runs are named in the outcome instead of
 * the kill switch reporting that nothing is running.
 */
async function liveFactoryPlans(
  root: string,
): Promise<{ plans: StopPlan[]; markers: StopMarker[] }> {
  let slugs: string[]
  try {
    slugs = await factoryStateSlugs(root)
  } catch (error) {
    return {
      plans: [],
      markers: [
        failedMarker(
          "Makina runs",
          "state unreadable",
          errorMessage(error),
          "Makina run state unreadable",
        ),
      ],
    }
  }
  const probed = await Promise.all(
    slugs.map(async (slug): Promise<StopPlan | undefined> => {
      try {
        return (await runLockIsLive(root, slug)) ? { slug } : undefined
      } catch (error) {
        return { slug, lockError: errorMessage(error) }
      }
    }),
  )
  const live = probed.filter((plan): plan is StopPlan => plan !== undefined)
  return { plans: await Promise.all(live.map((plan) => withRunFamily(root, plan))), markers: [] }
}

/**
 * Attach the run's owning session family from its checkpoint, loaded once. A
 * missing checkpoint names no family; an unreadable one records its cause so
 * the confirmation and outcome name the sessions that could not be resolved.
 */
async function withRunFamily(root: string, plan: StopPlan): Promise<StopPlan> {
  try {
    const checkpoint = await loadCheckpoint(root, plan.slug)
    return checkpoint?.invokingSessionID === undefined
      ? plan
      : { ...plan, invokingSessionID: checkpoint.invokingSessionID }
  } catch (error) {
    return { ...plan, familyError: errorMessage(error) }
  }
}

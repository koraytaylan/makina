/**
 * Host-neutral kill-switch model: which Makina runs and plan approvals a stop targets, the stop
 * markers that request each stop and re-probe it, the confirmation text, and the outcome report.
 * The Code Mode host's adapter supplies only the session discovery and the
 * interrupts; any host reuses this model to stop the same runs and approvals.
 */

import { liveApprovals, requestApprovalStop } from "./approvalControl.ts"
import { factoryStateSlugs, loadCheckpoint } from "./checkpoint.ts"
import { runIsStoppable, runLockIsLive, selfRepairIsLive } from "./checkpointLock.ts"
import { requestStop } from "./checkpointStop.ts"
import { plainFailureCause } from "./errorMessage.ts"
import { printableExcerpt } from "./excerpt.ts"
import { INVOKING_SESSION_ID_KEY } from "./externalKeys.ts"

const MAX_LISTED_SESSIONS = 20

/** A stop target that could not be enumerated; its message is already plain words, not a raw error. */
class UnenumeratedTargetError extends Error {}

/**
 * The plain-words cause of a rejected stop operation for a person to read. A target that could not
 * be enumerated carries its own cause; any other failure is named by plainFailureCause.
 */
function stopFailureCause(reason: unknown): string {
  if (reason instanceof UnenumeratedTargetError) {
    return reason.message
  }
  return plainFailureCause(reason)
}

/**
 * One stop operation paired with its settled result. `ended` records that a
 * rejected request's target was re-probed afterwards and proven to be no
 * longer running.
 */
interface StopOperation {
  label: string
  result: PromiseSettledResult<unknown>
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
  result: PromiseSettledResult<unknown>,
): Promise<boolean> {
  if (result.status !== "rejected" || !marker.ended) {
    return false
  }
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
function stopOutcome(
  markers: readonly StopOperation[],
  interrupts: readonly StopOperation[],
  unresolved: readonly UnresolvedFamily[] = [],
): { title: string; message: string; variant: "success" | "error" } {
  const requested = markers.filter((marker) => marker.result.status === "fulfilled")
  const finished = markers.filter(
    (marker) => marker.result.status === "rejected" && marker.ended === true,
  )
  const failedMarkers = rejectedOperations(markers)
  const stopped = interrupts.filter((session) => session.result.status === "fulfilled")
  const failedInterrupts = rejectedOperations(interrupts)
  const parts = [`${stopped.length} session(s) interrupted immediately`]
  if (requested.length > 0) {
    parts.push(`stop requested for ${requested.map((marker) => marker.label).join(", ")}`)
  }
  if (finished.length > 0) {
    parts.push(`already finished: ${finished.map((marker) => marker.label).join(", ")}`)
  }
  for (const marker of failedMarkers) {
    parts.push(`stop request failed for ${marker.label}: ${marker.reason}`)
  }
  for (const session of failedInterrupts) {
    parts.push(`interrupt failed for ${session.label}: ${session.reason}`)
  }
  for (const family of unresolved) {
    parts.push(`sessions that could not be identified for ${family.label}: ${family.cause}`)
  }
  const failures = failedMarkers.length + failedInterrupts.length + unresolved.length
  const successes = requested.length + stopped.length
  return {
    title: stopOutcomeTitle(successes, failures),
    message: parts.join("; "),
    variant: (failures > 0 && "error") || "success",
  }
}

function stopOutcomeTitle(successes: number, failures: number): string {
  if (failures === 0) {
    return "Makina stopped"
  }
  if (successes === 0) {
    return "Makina stop failed"
  }
  return "Makina partially stopped"
}

/** Rejected operations whose target was not proven to have ended, with their causes. */
function rejectedOperations(
  operations: readonly StopOperation[],
): { label: string; reason: string }[] {
  return operations.flatMap(({ label, result, ended }) => {
    if (result.status === "rejected" && ended !== true) {
      return [{ label, reason: stopFailureCause(result.reason) }]
    }
    return []
  })
}

/** A session's title for a person to read; the random session id is never shown. */
const UNTITLED_SESSION_LABEL = "an untitled session"

function sessionLabel(session: { title?: string }): string {
  return (
    printableExcerpt(session.title ?? "", MAX_SESSION_TITLE_LABEL).trim() || UNTITLED_SESSION_LABEL
  )
}

function unresolvedFamilies(plans: readonly StopPlan[]): UnresolvedFamily[] {
  return plans.flatMap((plan) => {
    if (plan.familyError === undefined) {
      return []
    }
    return [{ label: plan.slug, cause: plan.familyError }]
  })
}

/**
 * Confirm title naming every non-empty scope the kill switch will stop: the
 * relevant running sessions, the Makina runs (including an unlistable run
 * state) and the plan approvals proving in the background (including an
 * unreadable approval registry), so no stopped category is hidden behind
 * another's count.
 */
function stopTitle(counts: { sessions: number; runs: number; approvals: number }): string {
  let choice: string | undefined
  if (counts.sessions > 0) {
    choice = `${counts.sessions} relevant running session(s)`
  } else {
    choice = undefined
  }
  let choice2: string | undefined
  if (counts.runs > 0) {
    choice2 = `${counts.runs} Makina run(s)`
  } else {
    choice2 = undefined
  }
  let choice3: string | undefined
  if (counts.approvals > 0) {
    choice3 = `${counts.approvals} plan approval(s)`
  } else {
    choice3 = undefined
  }
  const parts = [choice, choice2, choice3].filter((part) => part !== undefined)
  const last = parts.pop()
  if (parts.length === 0) {
    return `Stop ${last}?`
  }
  return `Stop ${parts.join(", ")} and ${last}?`
}

function stopMessage(
  sessions: readonly { id: string; title?: string }[],
  markers: readonly StopMarker[],
): string {
  const markerLine = `Makina will request stops for: ${markers.map((marker) => marker.detail).join(", ")}`
  if (sessions.length === 0) {
    return markerLine
  }
  const listed = sessions
    .slice(0, MAX_LISTED_SESSIONS)
    .map((session) => `- ${sessionLabel(session)}`)
  const remaining = sessions.length - listed.length
  let choice4: string[]
  if (remaining > 0) {
    choice4 = [`- and ${remaining} more`]
  } else {
    choice4 = []
  }
  let choice5: string[]
  if (markers.length > 0) {
    choice5 = ["", markerLine]
  } else {
    choice5 = []
  }
  const lines = [
    `These ${sessions.length} relevant running session(s) will be stopped immediately:`,
    ...listed,
    ...choice4,
    ...choice5,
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
  let choice6: string[]
  if (plan.familyError === undefined) {
    choice6 = []
  } else {
    choice6 = [plan.familyError]
  }
  const familyCauses = [
    ...choice6,
    ...unexpanded.filter((family) => family.label === plan.slug).map((family) => family.cause),
  ]
  return {
    label: plan.slug,
    detail: familyCauses.reduce(familyDetail, lockDetail(plan.slug, plan.lockError)),
    request: () => requestStop(root, plan.slug, "kill-switch"),
    ended: async () => !(await runIsStoppable(root, plan.slug)),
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
      const label = approvalLabel(approval.label)
      return {
        label,
        detail: lockDetail(label, approval.lockError),
        request: () => requestApprovalStop(root, approval.token),
        ended: async () =>
          !(await liveApprovals(root)).some((live) => live.token === approval.token),
      }
    })
  } catch (error) {
    return [failedMarker("plan approvals", "registry unreadable", plainFailureCause(error))]
  }
}

/**
 * The person-facing name of a plan approval: the plan branch or draft it was started
 * for, as its lock records it. A lock that names none is reported as unidentified,
 * never by its internal token.
 */
function approvalLabel(label: string | undefined): string {
  if (label === undefined) {
    return "an unidentified plan approval"
  }
  return `plan approval ${label}`
}

function lockDetail(label: string, lockError: string | undefined): string {
  if (lockError === undefined) {
    return label
  }
  return `${label} (lock unverified: ${lockError})`
}

function familyDetail(detail: string, familyError: string): string {
  return `${detail} (sessions could not be identified: ${familyError})`
}

/**
 * The marker standing in for stop targets that could not be enumerated: its
 * detail names `label` with the `condition` and `cause`, and its write always
 * fails with that condition and cause, so the outcome names what the kill
 * switch could not stop and never counts it as stopped or as nothing running.
 */
function failedMarker(label: string, condition: string, cause: string): StopMarker {
  return {
    label,
    detail: `${label} (${condition}: ${cause})`,
    request: () => Promise.reject(new UnenumeratedTargetError(`${condition}: ${cause}`)),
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
  [INVOKING_SESSION_ID_KEY]?: string
  familyError?: string
}

/**
 * Runs whose lock, or whose automatic repair's lock, is live or cannot be judged. Each lock is probed on its own,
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
      markers: [failedMarker("Makina runs", "state unreadable", plainFailureCause(error))],
    }
  }
  const probed = await Promise.all(
    slugs.map(async (slug): Promise<StopPlan | undefined> => {
      try {
        const live = (await runLockIsLive(root, slug)) || (await selfRepairIsLive(root, slug))
        if (live) {
          return { slug }
        }
        return undefined
      } catch (error) {
        return { slug, lockError: plainFailureCause(error) }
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
    if (checkpoint?.invokingSessionID === undefined) {
      return plan
    }
    return { ...plan, [INVOKING_SESSION_ID_KEY]: checkpoint.invokingSessionID }
  } catch (error) {
    return { ...plan, familyError: plainFailureCause(error) }
  }
}

export type { StopMarker, StopOperation, StopPlan, UnresolvedFamily }
export {
  approvalMarkers,
  failedMarker,
  liveFactoryPlans,
  markerTargetEnded,
  runMarker,
  sessionLabel,
  stopFailureCause,
  stopMessage,
  stopOutcome,
  stopTitle,
  unresolvedFamilies,
}

/** The longest session title a one-line stop surface shows, in code units. */
export const MAX_SESSION_TITLE_LABEL = 80

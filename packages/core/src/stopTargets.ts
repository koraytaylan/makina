/** Host-neutral kill-switch targets: the live Makina runs, plan approvals and modes (auto mode, the watch) a stop names, and the stop markers that request each stop and re-probe it. */

import { liveApprovals, requestApprovalStop } from "./approvalControl.ts"
import { factoryStateSlugs, loadCheckpoint } from "./checkpoint.ts"
import {
  admissionIsLive,
  repairIsLive,
  runIsStoppable,
  runLockIsLive,
  selfRepairIsLive,
} from "./checkpointLock.ts"
import { requestStop } from "./checkpointStop.ts"
import { plainFailureCause } from "./errorMessage.ts"
import { INVOKING_SESSION_ID_KEY } from "./externalKeys.ts"
import { AUTO_MODE_OPERATION, liveModes, MODE_LABELS, requestModeStop } from "./modeControl.ts"
import { stopOperation, stoppableOperations } from "./operationStop.ts"

/** A stop target that could not be enumerated; its message is already plain words, not a raw error. */
class UnenumeratedTargetError extends Error {}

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

function unresolvedFamilies(plans: readonly StopPlan[]): UnresolvedFamily[] {
  return plans.flatMap((plan) => {
    if (plan.familyError === undefined) {
      return []
    }
    return [{ label: plan.slug, cause: plan.familyError }]
  })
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
 * Markers for the modes that keep starting runs, the watch and every auto mode, so a stop ends the
 * mode itself and it starts nothing further. A registry that cannot be listed becomes one marker
 * per mode whose write fails with that cause, as for plan approvals.
 */
async function modeMarkers(root: string): Promise<StopMarker[]> {
  try {
    return (await liveModes(root)).map((mode) => {
      const label = MODE_LABELS[mode.kind]
      return {
        label,
        detail: lockDetail(label, mode.lockError),
        request: () => requestModeStop(root, mode),
        ended: async () =>
          !(await liveModes(root)).some(
            (live) => live.kind === mode.kind && live.token === mode.token,
          ),
      }
    })
  } catch (error) {
    const cause = plainFailureCause(error)
    return Object.values(MODE_LABELS).map((label) =>
      failedMarker(label, "registry unreadable", cause),
    )
  }
}

/**
 * Markers for the operations a person can stop on their own, as a repair of a planning batch. One
 * whose plans all have a run marker is stopped by those, as auto mode is by its mode's marker, and is
 * not named twice. A listing that
 * fails becomes one marker whose write fails with that cause, as for plan approvals.
 */
async function operationMarkers(root: string, runs: readonly StopPlan[]): Promise<StopMarker[]> {
  const running = new Set(runs.map((plan) => plan.slug))
  try {
    return (await stoppableOperations(root))
      .filter(({ operation }) => operation.name !== AUTO_MODE_OPERATION)
      .filter(({ operation }) => {
        const plans = operation.plans ?? []
        return plans.length === 0 || !plans.every((plan) => running.has(plan))
      })
      .map((card) => {
        const label = `${card.operation.name.toLowerCase()} of ${card.title}`
        return {
          label,
          detail: label,
          request: () => stopOperation(root, card),
          ended: async () => !(await stoppableOperations(root)).some((live) => live.id === card.id),
        }
      })
  } catch (error) {
    return [failedMarker("other work", "registry unreadable", plainFailureCause(error))]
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
 * Runs whose lock, or whose automatic repair's or person-started repair's lock, is live or cannot be judged. Each lock is probed on its own,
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
        const live =
          (await runLockIsLive(root, slug)) ||
          (await selfRepairIsLive(root, slug)) ||
          (await admissionIsLive(root, slug)) ||
          (await repairIsLive(root, slug))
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

export type { StopMarker, StopPlan, UnresolvedFamily }
export {
  approvalMarkers,
  failedMarker,
  liveFactoryPlans,
  markerTargetEnded,
  modeMarkers,
  operationMarkers,
  runMarker,
  UnenumeratedTargetError,
  unresolvedFamilies,
}

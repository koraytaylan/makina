/**
 * Witness sources another pending plan changes. A plan's execution witness pins
 * facts about tracked files as they are when it is authored, but the plan runs
 * after every plan before it has landed. A fact pinned on a file an earlier
 * pending plan's task changes is a prediction, and a wrong one refuses the later
 * plan's start and costs a repair. The host lists these overlaps from the plans'
 * own records so the batch's integration review judges each one.
 */
import { countOf } from "./countText.ts"
import { validatePlan } from "./plan.ts"
import { pendingTasks } from "./planChecks.ts"
import { existingPlans } from "./planNumbers.ts"
import { planDirPath } from "./planPaths.ts"
import { mapSequentially } from "./sequential.ts"
import { touchCovers } from "./touchClaims.ts"
import type { Plan } from "./types.ts"

/** Overlaps one review is given in full; the rest are counted. */
const MAX_LISTED_OVERLAPS = 40

/** One witness source of a plan that a pending task of another plan changes. */
interface PinnedSourceOverlap {
  plan: string
  constraint: string
  source: string
  changedBy: string
  task: string
}

/**
 * Every constraint source of a `pinning` plan that a pending task of one of the
 * `changing` plans touches. A plan's own tasks are never listed: a witness is
 * scoped to them by the plan's own review.
 */
function pinnedSourceOverlaps(
  pinning: readonly Plan[],
  changing: readonly Plan[],
): PinnedSourceOverlap[] {
  const overlaps: PinnedSourceOverlap[] = []
  for (const plan of pinning) {
    const constraints = (plan.executionChecks ?? []).flatMap((check) => check.constraints ?? [])
    for (const constraint of constraints) {
      for (const source of constraint.sources) {
        overlaps.push(...sourceOverlaps(plan, { constraint: constraint.name, source }, changing))
      }
    }
  }
  return overlaps
}

/** The pending tasks of other plans that touch one pinned source of `plan`. */
function sourceOverlaps(
  plan: Plan,
  pinned: { constraint: string; source: string },
  changing: readonly Plan[],
): PinnedSourceOverlap[] {
  return changing
    .filter((other) => other.slug !== plan.slug)
    .flatMap((other) =>
      pendingTasks(other)
        .filter((task) => task.touches.some((touch) => touchCovers(touch, pinned.source)))
        .map((task) => ({ plan: plan.slug, ...pinned, changedBy: other.slug, task: task.id })),
    )
}

/**
 * The integration review's host evidence for the planning checkout `directory`:
 * the overlaps between the `batch` plans' witness sources and the pending tasks
 * of every plan of the checkout, or the empty string when there are none. A plan
 * that does not load is left out; its own review reports why it does not.
 */
async function pinnedSourceEvidence(directory: string, batch: readonly string[]): Promise<string> {
  const loaded = await mapSequentially(await existingPlans(directory), async (slug) => {
    const { plan } = await validatePlan(planDirPath(directory, slug), { authoring: false })
    return plan
  })
  const plans = loaded.filter((plan) => plan !== undefined)
  const overlaps = pinnedSourceOverlaps(
    plans.filter((plan) => batch.includes(plan.slug)),
    plans,
  )
  if (overlaps.length === 0) {
    return ""
  }
  const listed = overlaps
    .slice(0, MAX_LISTED_OVERLAPS)
    .map(
      (overlap) =>
        `- plan ${overlap.plan}, constraint '${overlap.constraint}' pins ${overlap.source}; plan ${overlap.changedBy}, task ${overlap.task} changes that file`,
    )
  if (overlaps.length > MAX_LISTED_OVERLAPS) {
    listed.push(`- and ${countOf(overlaps.length - MAX_LISTED_OVERLAPS, "more overlap")}`)
  }
  return `Witness sources that a pending task of another plan changes (computed by the host from the plans' touches). Each witness pins a fact about a file as it is now, but its plan starts only after the task named has changed that file, so a fact that task does not leave true refuses the plan's start. For each line, read the pinned check and the named task's packet: unless the packet keeps or produces exactly the pinned fact, it is a medium finding against the pinning plan, whose witness must pin what that task leaves or a file no pending plan changes.\n${listed.join("\n")}`
}

export type { PinnedSourceOverlap }
export { MAX_LISTED_OVERLAPS, pinnedSourceEvidence, pinnedSourceOverlaps }

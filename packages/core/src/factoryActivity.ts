import { slugDir } from "./checkpoint.ts"
import { appendDiagnostic } from "./diagnostics.ts"
import { errorMessage } from "./errorMessage.ts"
import type { FactoryDeps } from "./factoryTypes.ts"
import { reloadSafeRegistry } from "./hostRegistry.ts"
import { clearFactoryActivity, type FactoryActivity, writeFactoryActivity } from "./progress.ts"
import { createKeyedSerializer } from "./sequential.ts"

/** The caller-supplied fields of one activity snapshot; the clock fields are stamped on build. */
type ActivityInput = Omit<FactoryActivity, "updatedAt" | "lastProgressAt">

/** Build one activity snapshot with a consistent clock. */
function factoryActivity(input: ActivityInput): FactoryActivity {
  const now = Date.now()
  return { ...input, updatedAt: now, lastProgressAt: now }
}

/** The run fields that name one plan's activity snapshot. */
type ActivityOwner = Pick<FactoryDeps, "root" | "plan">

/** Each plan's activity update queue; an idle queue removes itself. */
const activityQueues = createKeyedSerializer()

/**
 * Apply one plan's activity updates strictly in issue order. Each write is
 * atomic on its own but renames in completion order, so an unordered earlier
 * snapshot could replace a later one; detached reporter snapshots, awaited
 * publications and the run's clear therefore share one queue. A failed update
 * rejects only its own caller and never blocks the next one.
 */
function queueActivityUpdate(owner: ActivityOwner, update: () => Promise<void>): Promise<void> {
  return activityQueues.run(slugDir(owner.root, owner.plan.slug), update)
}

/** Told each activity snapshot a run publishes, or undefined once it clears its activity. */
type RunActivityListener = (activity: FactoryActivity | undefined) => void

/** Process-wide observers of each plan's run activity, keyed by the plan's state directory. */
function activityListeners(): Map<string, Set<RunActivityListener>> {
  return reloadSafeRegistry<{ listeners: Map<string, Set<RunActivityListener>> }>(
    "run-activity-listeners",
    () => ({ listeners: new Map() }),
  ).listeners
}

/** Tell every observer of `owner`'s plan, in issue order, without letting one observer fail the run. */
function announceActivity(owner: ActivityOwner, activity: FactoryActivity | undefined): void {
  for (const listener of activityListeners().get(slugDir(owner.root, owner.plan.slug)) ?? []) {
    try {
      listener(activity)
    } catch (error) {
      // An observer only renders progress; its failure never reaches the run it observes.
      appendDiagnostic(`run activity observer failed: ${errorMessage(error)}`)
    }
  }
}

/**
 * Observe the activity of plan `slug` in `root` as each snapshot is written,
 * in issue order; the returned function stops observing.
 */
function observeRunActivity(root: string, slug: string, listener: RunActivityListener): () => void {
  const key = slugDir(root, slug)
  const listeners = activityListeners()
  const observers = listeners.get(key) ?? new Set<RunActivityListener>()
  listeners.set(key, observers)
  observers.add(listener)
  return () => {
    observers.delete(listener)
    if (observers.size === 0 && listeners.get(key) === observers) {
      listeners.delete(key)
    }
  }
}

/** Replace this plan's activity snapshot, in issue order with every other activity update. */
function writeRunActivity(owner: ActivityOwner, activity: FactoryActivity): Promise<void> {
  return queueActivityUpdate(owner, async () => {
    await writeFactoryActivity(owner.root, owner.plan.slug, activity)
    announceActivity(owner, activity)
  })
}

/** Remove this plan's activity snapshot after every activity update issued before it. */
function clearRunActivity(owner: ActivityOwner): Promise<void> {
  return queueActivityUpdate(owner, async () => {
    await clearFactoryActivity(owner.root, owner.plan.slug)
    announceActivity(owner, undefined)
  })
}

/**
 * Publish a progress-only activity snapshot without letting a failed dashboard
 * write fail the host work it reports: the failure is logged with `what` and
 * swallowed. The write stays awaited so this plan's activity queue keeps its
 * issue order.
 */
async function publishProgress(
  deps: FactoryDeps,
  input: ActivityInput,
  what = "activity",
): Promise<void> {
  try {
    await writeRunActivity(deps, factoryActivity(input))
  } catch (error) {
    deps.log(`${what} update failed: ${errorMessage(error)}`)
  }
}

/**
 * Say which host step an admitted run is on before its first task starts, so a person never reads
 * that setup as tasks under way. `label` is the whole sentence shown.
 */
function publishSetupStep(deps: FactoryDeps, label: string): Promise<void> {
  return publishProgress(deps, {
    stage: "setup",
    label,
    completed: 0,
    total: 0,
    startedAt: Date.now(),
  })
}

export type { ActivityInput }
export {
  clearRunActivity,
  factoryActivity,
  observeRunActivity,
  publishProgress,
  publishSetupStep,
  writeRunActivity,
}

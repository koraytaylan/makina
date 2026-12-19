/** Read-only views of the intake records: their status for a display, and the item a plan came from. */
import { listDashboardIntake, listIntakeRecords } from "./intakeRecord.ts"
import type { IntakeRecord } from "./intakeRecordShape.ts"
import { resolveTracker } from "./services.ts"
import type { FactoryConfig } from "./types.ts"
import type { TrackerTarget } from "./workSource.ts"

/** One taken or deferred item as a status display shows it. */
type IntakeStatusEntry = Pick<
  IntakeRecord,
  | "source"
  | "key"
  | "url"
  | "title"
  | "state"
  | "branch"
  | "plans"
  | "left"
  | "leftReasons"
  | "cause"
  | "approvalRetry"
  | "completionDelivery"
  | "closeRetry"
  | "partsRetry"
>

/**
 * Every item taken or deferred for this tracker, in record order. Empty for plan records.
 * @throws {Error} Naming the first record that cannot be read or is invalid.
 */
async function intakeStatus(root: string, config: FactoryConfig): Promise<IntakeStatusEntry[]> {
  if (config.source === undefined) {
    return []
  }
  const { target } = await resolveTracker({ root, config }, config.source)
  const records = await listDashboardIntake(root, target)
  return records.map(
    ({
      source,
      key,
      url,
      title,
      state,
      branch,
      plans,
      left,
      leftReasons,
      cause,
      approvalRetry,
      completionDelivery,
      closeRetry,
      partsRetry,
    }) => ({
      source,
      key,
      url,
      title,
      state,
      ...(branch !== undefined && { branch }),
      ...(plans !== undefined && { plans }),
      ...(left !== undefined && { left }),
      ...(leftReasons !== undefined && { leftReasons }),
      ...(cause !== undefined && { cause }),
      ...(partsRetry !== undefined && { partsRetry }),
      ...(approvalRetry !== undefined && { approvalRetry }),
      ...(completionDelivery !== undefined && { completionDelivery }),
      ...(closeRetry !== undefined && { closeRetry }),
    }),
  )
}

/** The tracker item a plan was read from, as its intake record names it. */
type PlanItem = Pick<IntakeRecord, "source" | "key" | "url" | "title">

/**
 * The item the plan `slug` was read from: the taken item of the configured source whose approved
 * batch published that plan, or undefined when there is none. Only the intake records are read: no
 * tracker is asked and no token is read.
 * @throws {Error} Naming the first record that cannot be read or is invalid.
 */
async function planItem(
  root: string,
  target: TrackerTarget | undefined,
  slug: string,
): Promise<PlanItem | undefined> {
  if (target === undefined) {
    return undefined
  }
  const records = await listIntakeRecords(root, target)
  const record = records.find((candidate) => candidate.plans?.includes(slug))
  if (record === undefined) {
    return undefined
  }
  const { source, key, url, title } = record
  return { source, key, url, title }
}

export type { IntakeStatusEntry, PlanItem }
export { intakeStatus, planItem }

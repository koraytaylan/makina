/** Read-only views of the intake records: their status for a display, and the item a plan came from. */
import { BRANCH_REF_PREFIX, isAncestor, OBJECT_ID_PATTERN } from "./gitRepository.ts"
import { listDashboardIntake, listIntakeRecords } from "./intakeRecord.ts"
import type { IntakeRecord } from "./intakeRecordShape.ts"
import { listPlanningRecords, selectPlanningRecord } from "./planningRecords.ts"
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

/** An approval can publish the plan before intake has recorded its slugs. Check the exact batch. */
async function newlyApprovedItem(
  root: string,
  records: readonly IntakeRecord[],
  slug: string,
  onStableMiss?: () => void,
): Promise<IntakeRecord | undefined> {
  const ready = records.filter((candidate) => candidate.state === "ready")
  const branches = new Set(ready.map((candidate) => candidate.branch))
  if (branches.size === 0) {
    onStableMiss?.()
    return undefined
  }
  const batches = (await listPlanningRecords(root)).filter(
    (candidate) =>
      branches.has(candidate.branch) && candidate.plans.some((plan) => plan.slug === slug),
  )
  if (batches.length === 0) {
    onStableMiss?.()
    return undefined
  }
  const batch = selectPlanningRecord(batches, slug)
  if (batch.approvedOid === undefined) {
    return undefined
  }
  const matches = ready.filter((candidate) => candidate.branch === batch.branch)
  if (matches.length > 1) {
    throw new Error(`several intake records claim ${batch.branch} for plan ${slug}`)
  }
  if (
    !(
      OBJECT_ID_PATTERN.test(batch.approvedOid) &&
      OBJECT_ID_PATTERN.test(batch.readyOid ?? "") &&
      (await isAncestor(root, batch.approvedOid, `${BRANCH_REF_PREFIX}${batch.baseBranch}`))
    )
  ) {
    throw new Error(`approval of ${batch.branch} is not on ${batch.baseBranch}`)
  }
  return matches[0]
}

/**
 * The item the plan `slug` was read from: the taken item of the configured source whose approved
 * batch published that plan, or undefined when there is none. The identity comes only from intake,
 * without a tracker or token. A miss is stable until intake changes only when no approval is pending.
 * @throws {Error} Naming the first record that cannot be read or is invalid.
 */
async function planItem(
  root: string,
  target: TrackerTarget | undefined,
  slug: string,
  onStableMiss?: () => void,
): Promise<PlanItem | undefined> {
  if (target === undefined) {
    return undefined
  }
  const records = await listIntakeRecords(root, target)
  const record =
    records.find((candidate) => candidate.state !== "ready" && candidate.plans?.includes(slug)) ??
    (await newlyApprovedItem(root, records, slug, onStableMiss))
  if (record === undefined) {
    return undefined
  }
  const { source, key, url, title } = record
  return { source, key, url, title }
}

export type { IntakeStatusEntry, PlanItem }
export { intakeStatus, planItem }

import { readdir } from "node:fs/promises"
import { compareCodeUnits } from "./compare.ts"
import {
  invalidPlanningRecordPlan,
  UNREADABLE_PLANNING_DIRECTORY,
  unreadableDirectoryPlan,
} from "./dashboardInvalid.ts"
import type { DashboardPlan } from "./dashboardTypes.ts"
import { errorMessage } from "./errorMessage.ts"
import { isMissingFileError } from "./fsPath.ts"
import { branchExists, tryRepositoryRoot } from "./gitRepository.ts"
import {
  PLANNING_RECORD_EXTENSION,
  type PlanningRecordBase,
  planningDirectory,
  planningRecordBases,
  readPlanningRecord,
} from "./planningRecords.ts"
import type { PlanningRecord } from "./planningTypes.ts"
import { repositoryIdentity } from "./stateHome.ts"

/**
 * Read pending planning batches for display only. Unlike the strict planning
 * reader, each record fails in isolation, and approved records are dropped
 * before any Git probe so retained approvals cost nothing per poll. Every
 * checkout's planning directory is listed, so batches authored from linked
 * worktrees or saved under legacy per-checkout keys stay visible.
 */
async function readPendingPlanningRecords(
  root: string,
  repository?: string,
): Promise<{ batches: PlanningRecord[]; invalid: DashboardPlan[] }> {
  const { bases, invalid } = await displayPlanningRecordBases(root, repository)
  const listings = await Promise.all(bases.map((base) => readPendingPlanningBase(root, base)))
  // Bases are distinct, so valid records cannot repeat (each names its own
  // directory), but unlistable bases share the stand-in slug and same-named
  // invalid files share one visible slug; such entries merge into one whose
  // cause names every distinct failure, so no checkout's cause is hidden.
  return {
    batches: listings.flatMap((listing) => listing.batches),
    invalid: mergeInvalidRecordPlans([
      ...invalid,
      ...listings.flatMap((listing) => listing.invalid),
    ]),
  }
}

/** Separates the distinct causes of invalid entries merged under one slug. */
const MERGED_CAUSE_SEPARATOR = "; "

/**
 * Merge invalid entries sharing one slug into the first of them, whose cause
 * becomes every distinct cause, de-duplicated and sorted by code unit so the
 * merged text is deterministic whatever order the bases were listed in.
 */
function mergeInvalidRecordPlans(plans: readonly DashboardPlan[]): DashboardPlan[] {
  const bySlug = new Map<string, { plan: DashboardPlan; causes: Set<string> }>()
  for (const plan of plans) {
    const kept = bySlug.get(plan.slug) ?? { plan, causes: new Set<string>() }
    if (plan.checkpointError !== undefined) {
      kept.causes.add(plan.checkpointError)
    }
    bySlug.set(plan.slug, kept)
  }
  return [...bySlug.values()].map(({ plan, causes }) => {
    if (causes.size <= 1) {
      return plan
    }
    return {
      ...plan,
      checkpointError: [...causes].toSorted(compareCodeUnits).join(MERGED_CAUSE_SEPARATOR),
    }
  })
}

/**
 * The planning directories to display. A non-repository root still shows the
 * records under its own checkout key. When a repository's checkouts cannot be
 * enumerated, its shared-identity and own directories are still listed beside
 * one entry naming the failure, so no batch disappears over a hidden cause.
 */
async function displayPlanningRecordBases(
  root: string,
  repository?: string,
): Promise<{ bases: PlanningRecordBase[]; invalid: DashboardPlan[] }> {
  try {
    return { bases: await planningRecordBases(root, repository), invalid: [] }
  } catch (error) {
    const own = { base: planningDirectory(root), repository: root }
    if ((await tryRepositoryRoot(root).catch(() => undefined)) === undefined) {
      return { bases: [own], invalid: [] }
    }
    const resolvedRepository = repository ?? (await repositoryIdentity(root).catch(() => root))
    const shared = { base: planningDirectory(resolvedRepository), repository: resolvedRepository }
    let choice13: { base: string; repository: string }[]
    if (shared.base === own.base) {
      choice13 = [own]
    } else {
      choice13 = [shared, own]
    }
    return {
      bases: choice13,
      invalid: [unreadableDirectoryPlan(UNREADABLE_PLANNING_DIRECTORY, error)],
    }
  }
}

/** One planning directory's pending batches; only a missing directory reads as empty. */
async function readPendingPlanningBase(
  root: string,
  { base, repository }: PlanningRecordBase,
): Promise<{ batches: PlanningRecord[]; invalid: DashboardPlan[] }> {
  let entries: string[]
  try {
    entries = await readdir(base)
  } catch (error) {
    let choice14: DashboardPlan[]
    if (isMissingFileError(error)) {
      choice14 = []
    } else {
      choice14 = [unreadableDirectoryPlan(UNREADABLE_PLANNING_DIRECTORY, error)]
    }
    return {
      batches: [],
      invalid: choice14,
    }
  }
  const results = await Promise.all(
    entries
      .filter((entry) => entry.endsWith(PLANNING_RECORD_EXTENSION))
      .toSorted(compareCodeUnits)
      .map((file) =>
        readPendingPlanningRecord(root, repository, base, file).then(
          (batch) => ({ batch }),
          (error: unknown) => ({ invalid: { file, cause: planningRecordCause(file, error) } }),
        ),
      ),
  )
  return {
    batches: results.flatMap((result) => {
      if ("batch" in result && result.batch) {
        return [result.batch]
      }
      return []
    }),
    invalid: results.flatMap((result) => {
      if ("invalid" in result) {
        return [invalidPlanningRecordPlan(result.invalid)]
      }
      return []
    }),
  }
}

/**
 * A pending batch from the strict planning reader, or undefined once approved
 * or when its branch is gone; branches are shared, so `root` answers for every checkout.
 */
async function readPendingPlanningRecord(
  root: string,
  repository: string | undefined,
  base: string,
  file: string,
): Promise<PlanningRecord | undefined> {
  const batch = await readPlanningRecord(repository, base, file)
  if (batch.approvedOid) {
    return undefined
  }
  if (await branchExists(root, batch.branch)) {
    return batch
  }
  return undefined
}

/**
 * The cause shown after the dashboard's own `invalid planning record: <file>:`
 * prefix, without the strict reader's equivalent prefix repeated inside it.
 */
function planningRecordCause(file: string, error: unknown): string {
  const message = errorMessage(error)
  const prefix = `invalid planning record ${file}: `
  if (message.startsWith(prefix)) {
    return message.slice(prefix.length)
  }
  return message
}

export { readPendingPlanningRecords }

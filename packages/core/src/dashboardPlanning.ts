import { readdir, stat } from "node:fs/promises"
import { join } from "node:path"
import { PLANNING_BRANCH_PREFIX } from "./checkpoint.ts"
import { compareCodeUnits } from "./compare.ts"
import {
  invalidPlanningRecordPlan,
  UNREADABLE_PLANNING_DIRECTORY,
  unreadableDirectoryPlan,
} from "./dashboardInvalid.ts"
import type { DashboardPlan } from "./dashboardTypes.ts"
import { errorMessage } from "./errorMessage.ts"
import { isMissingFileError } from "./fsPath.ts"
import { branchExists, existingBranches, tryRepositoryRoot } from "./gitRepository.ts"
import {
  PLANNING_RECORD_EXTENSION,
  type PlanningRecordBase,
  planningDirectory,
  planningRecordBases,
  readPlanningRecord,
} from "./planningRecords.ts"
import type { PlanningRecord } from "./planningTypes.ts"
import { repositoryIdentity } from "./stateHome.ts"

type PendingPlanningBatch = PlanningRecord & { readonly savedAt?: number }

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
): Promise<{ batches: PendingPlanningBatch[]; invalid: DashboardPlan[] }> {
  const { bases, invalid } = await displayPlanningRecordBases(root, repository)
  const listings = await Promise.all(bases.map((base) => readPendingPlanningBase(base)))
  const { batches, invalid: branchInvalid } = await resolvePendingBranches(
    root,
    listings.flatMap((listing) => listing.candidates),
  )
  // Bases are distinct, so valid records cannot repeat (each names its own
  // directory), but unlistable bases share the stand-in slug and same-named
  // invalid files share one visible slug; such entries merge into one whose
  // cause names every distinct failure, so no checkout's cause is hidden.
  return {
    batches,
    invalid: mergeInvalidRecordPlans([
      ...invalid,
      ...listings.flatMap((listing) => listing.invalid),
      ...branchInvalid,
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

interface UnapprovedPlanningRecord {
  readonly file: string
  readonly batch: PendingPlanningBatch
}

/** One planning directory's unapproved record candidates; only a missing directory reads as empty. */
async function readPendingPlanningBase({ base, repository }: PlanningRecordBase): Promise<{
  candidates: UnapprovedPlanningRecord[]
  invalid: DashboardPlan[]
}> {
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
      candidates: [],
      invalid: choice14,
    }
  }
  const results = await Promise.all(
    entries
      .filter((entry) => entry.endsWith(PLANNING_RECORD_EXTENSION))
      .toSorted(compareCodeUnits)
      .map((file) =>
        readUnapprovedPlanningRecord(repository, base, file).then(
          (candidate) => ({ candidate }),
          (error: unknown) => ({ invalid: { file, cause: planningRecordCause(file, error) } }),
        ),
      ),
  )
  return {
    candidates: results.flatMap((result) => {
      if ("candidate" in result && result.candidate !== undefined) {
        return [result.candidate]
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

async function resolvePendingBranches(
  root: string,
  candidates: readonly UnapprovedPlanningRecord[],
): Promise<{ batches: PendingPlanningBatch[]; invalid: DashboardPlan[] }> {
  if (candidates.length === 0) {
    return { batches: [], invalid: [] }
  }
  let branches: ReadonlySet<string> | undefined
  if (candidates.length > 1) {
    branches = await existingBranches(root, PLANNING_BRANCH_PREFIX)
  }
  if (branches !== undefined) {
    return {
      batches: candidates
        .filter(({ batch }) => branches.has(batch.branch))
        .map(({ batch }) => batch),
      invalid: [],
    }
  }
  const checked = await Promise.all(
    candidates.map(({ file, batch }) =>
      branchExists(root, batch.branch).then(
        (exists) => {
          if (exists) {
            return { batch }
          }
          return {}
        },
        (error: unknown) => ({ invalid: { file, cause: planningRecordCause(file, error) } }),
      ),
    ),
  )
  return {
    batches: checked.flatMap((entry) => {
      if ("batch" in entry && entry.batch !== undefined) {
        return [entry.batch]
      }
      return []
    }),
    invalid: checked.flatMap((entry) => {
      if ("invalid" in entry && entry.invalid !== undefined) {
        return [invalidPlanningRecordPlan(entry.invalid)]
      }
      return []
    }),
  }
}

/**
 * An unapproved batch from the strict planning reader, or undefined once approved.
 */
async function readUnapprovedPlanningRecord(
  repository: string | undefined,
  base: string,
  file: string,
): Promise<UnapprovedPlanningRecord | undefined> {
  const batch = await readPlanningRecord(repository, base, file)
  if (batch.approvedOid) {
    return undefined
  }
  const info = await stat(join(base, file)).catch(() => undefined)
  if (info === undefined) {
    return { file, batch }
  }
  return { file, batch: { ...batch, savedAt: info.mtimeMs } }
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

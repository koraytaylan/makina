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
import { cacheableSignature, isMissingFileError } from "./fsPath.ts"
import {
  BRANCH_REF_PREFIX,
  branchExists,
  branchHeads,
  resolveRevision,
  tryRepositoryRoot,
} from "./gitRepository.ts"
import { type BoundedCacheScan, boundedCacheScan, reloadSafeRegistry } from "./hostRegistry.ts"
import {
  PLANNING_RECORD_EXTENSION,
  planningDirectory,
  planningHome,
  readPlanningRecord,
} from "./planningRecordRead.ts"
import { type PlanningRecordBase, planningRecordBases } from "./planningRecords.ts"
import type { PlanningRecord } from "./planningTypes.ts"
import { PLAN_DOCUMENT_READ_LIMIT } from "./planPaths.ts"
import { mapBounded } from "./sequential.ts"
import { repositoryIdentity } from "./stateHome.ts"

const APPROVED_RECORD_CACHE_NAME = "dashboard.approvedPlanningRecords"
const MAX_CACHED_APPROVED_RECORDS = 2048

/** A batch with when its record was saved and, when Git listed it, the commit its branch is on. */
type PendingPlanningBatch = PlanningRecord & {
  readonly savedAt?: number
  readonly headOid?: string
}

/**
 * Read pending planning batches for display only. Unlike the strict planning
 * reader, each record fails in isolation. Approved records skip Git probes,
 * and only unchanged validated approvals can skip a file read. Every checkout's
 * planning directory is listed, including those keyed by legacy worktrees.
 */
async function readPendingPlanningRecords(
  root: string,
  repository?: string,
): Promise<{ batches: PendingPlanningBatch[]; invalid: DashboardPlan[] }> {
  const { bases, invalid } = await displayPlanningRecordBases(root, repository)
  const listings = await mapBounded(bases, PLAN_DOCUMENT_READ_LIMIT, listPlanningBase)
  const cache = boundedCacheScan<string>(APPROVED_RECORD_CACHE_NAME, MAX_CACHED_APPROVED_RECORDS)
  const records = await mapBounded(
    listings.flatMap(({ files }) => files),
    PLAN_DOCUMENT_READ_LIMIT,
    (file) => readDisplayPlanningRecord(file, cache),
  )
  cache.publish()
  const { batches, invalid: branchInvalid } = await resolvePendingBranches(
    root,
    records.map(({ candidate }) => candidate).filter((candidate) => candidate !== undefined),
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
      ...records.map((record) => record.invalid).filter((plan) => plan !== undefined),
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

/** Only overlapping display reads share discovery. Admission always reads its own registrations. */
async function sharedDisplayBases(
  root: string,
  repository?: string,
): Promise<PlanningRecordBase[]> {
  const pending = reloadSafeRegistry(
    "dashboard.planningBases",
    () => new Map<string, Promise<PlanningRecordBase[]>>(),
  )
  const key = JSON.stringify([planningHome(), root, repository])
  const existing = pending.get(key)
  if (existing) {
    return existing
  }
  const bases = planningRecordBases(root, repository)
  pending.set(key, bases)
  try {
    return await bases
  } finally {
    pending.delete(key)
  }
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
    return { bases: await sharedDisplayBases(root, repository), invalid: [] }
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

interface PlanningRecordFile extends PlanningRecordBase {
  readonly file: string
}

/** List one planning directory; only a missing directory reads as empty. */
async function listPlanningBase(location: PlanningRecordBase): Promise<{
  files: PlanningRecordFile[]
  invalid: DashboardPlan[]
}> {
  let entries: string[]
  try {
    entries = await readdir(location.base)
  } catch (error) {
    if (isMissingFileError(error)) {
      return { files: [], invalid: [] }
    }
    return {
      files: [],
      invalid: [unreadableDirectoryPlan(UNREADABLE_PLANNING_DIRECTORY, error)],
    }
  }
  return {
    files: entries
      .filter((entry) => entry.endsWith(PLANNING_RECORD_EXTENSION))
      .toSorted(compareCodeUnits)
      .map((file) => ({ ...location, file })),
    invalid: [],
  }
}

/** `batch` with the commit its branch is on, or nothing when the branch is gone. */
function withHead(
  batch: PendingPlanningBatch,
  heads: ReadonlyMap<string, string>,
): PendingPlanningBatch[] {
  const headOid = heads.get(batch.branch)
  if (headOid === undefined) {
    return []
  }
  return [{ ...batch, headOid }]
}

/**
 * `batch` when its branch exists, with the commit that branch is on when a review names one to
 * compare it with; undefined when the branch is gone.
 */
async function probeBranch(
  root: string,
  batch: PendingPlanningBatch,
): Promise<PendingPlanningBatch | undefined> {
  if (!(await branchExists(root, batch.branch))) {
    return undefined
  }
  if (batch.readyOid === undefined) {
    return batch
  }
  const headOid = await resolveRevision(root, `${BRANCH_REF_PREFIX}${batch.branch}`)
  if (headOid === undefined) {
    return undefined
  }
  return { ...batch, headOid }
}

async function resolvePendingBranches(
  root: string,
  candidates: readonly UnapprovedPlanningRecord[],
): Promise<{ batches: PendingPlanningBatch[]; invalid: DashboardPlan[] }> {
  if (candidates.length === 0) {
    return { batches: [], invalid: [] }
  }
  // One listing serves several batches; a single one is probed by its own name.
  let heads: ReadonlyMap<string, string> | undefined
  if (candidates.length > 1) {
    heads = await branchHeads(root, PLANNING_BRANCH_PREFIX)
  }
  if (heads !== undefined) {
    return {
      batches: candidates.flatMap(({ batch }) => withHead(batch, heads)),
      invalid: [],
    }
  }
  const checked = await mapBounded(candidates, PLAN_DOCUMENT_READ_LIMIT, ({ file, batch }) =>
    probeBranch(root, batch).then(
      (found) => {
        if (found !== undefined) {
          return { batch: found }
        }
        return {}
      },
      (error: unknown) => ({ invalid: { file, cause: planningRecordCause(file, error) } }),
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

/** Remember only an approval whose file stayed unchanged throughout strict validation. */
async function readDisplayPlanningRecord(
  { repository, base, file }: PlanningRecordFile,
  cache: BoundedCacheScan<string>,
): Promise<{ candidate?: UnapprovedPlanningRecord; invalid?: DashboardPlan }> {
  const path = join(base, file)
  const key = JSON.stringify([path, repository])
  const signature = await cacheableSignature(path)
  if (signature !== undefined && signature === cache.get(key)) {
    cache.keep(key, signature)
    return {}
  }
  try {
    const batch = await readPlanningRecord(repository, base, file)
    if (batch.approvedOid) {
      if (signature !== undefined && signature === (await cacheableSignature(path))) {
        cache.keep(key, signature)
      }
      return {}
    }
    const info = await stat(path).catch(() => undefined)
    return { candidate: { file, batch: { ...batch, ...(info && { savedAt: info.mtimeMs }) } } }
  } catch (error) {
    return { invalid: invalidPlanningRecordPlan({ file, cause: planningRecordCause(file, error) }) }
  }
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

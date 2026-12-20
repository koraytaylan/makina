/** Host-owned planning records: their state paths, reading, validation of their shape and location, listing and batch selection. */
import { lstat, readdir, realpath } from "node:fs/promises"
import { basename, dirname, join, resolve } from "node:path"
import { PLANNING_BRANCH_PREFIX } from "./checkpoint.ts"
import { compareCodeUnits } from "./compare.ts"
import { cacheableSignature, pathPresent, unlessMissing, writeFileAtomic } from "./fsPath.ts"
import { GIT_ENTRY } from "./gitDirectoryNames.ts"
import { branchExists, existingBranches } from "./gitRepository.ts"
import { listWorktrees, parseWorktreeListing } from "./gitWorktree.ts"
import { type BoundedCacheScan, boundedCacheScan } from "./hostRegistry.ts"
import { matchesPlanNumber } from "./planNumbers.ts"
import {
  PLANNING_RECORD_EXTENSION,
  planningDirectory,
  planningHome,
  readPlanningRecord,
} from "./planningRecordRead.ts"
import type { PlanningRecord } from "./planningTypes.ts"
import { PLAN_DOCUMENT_READ_LIMIT } from "./planPaths.ts"
import { mapBounded } from "./sequential.ts"
import { repositoryIdentity } from "./stateHome.ts"

const PLANNING_RECORD_CACHE_NAME = "planning.validatedRecords"
const MAX_CACHED_PLANNING_RECORDS = 2048
const MAX_CACHED_PLANNING_RECORD_BYTES = 32_768

interface CachedPlanningRecord {
  readonly signature: string
  readonly record: PlanningRecord
}

/**
 * The planning checkouts of every repository: each directory directly under a repository's planning directory that
 * holds a `.git` entry, as a worktree does. The records beside them are not checkouts.
 */
async function planningCheckouts(): Promise<string[]> {
  const home = planningHome()
  const repositories = (await unlessMissing(readdir(home, { withFileTypes: true }))) ?? []
  const directories = repositories
    .filter((entry) => entry.isDirectory())
    .map((entry) => join(home, entry.name))
  const listed = await Promise.all(
    directories.map(async (directory) =>
      ((await unlessMissing(readdir(directory, { withFileTypes: true }))) ?? [])
        .filter((entry) => entry.isDirectory())
        .map((entry) => join(directory, entry.name)),
    ),
  )
  const candidates = listed.flat()
  const present = await Promise.all(candidates.map((path) => pathPresent(join(path, ".git"))))
  return candidates.filter((_path, index) => present[index])
}

/** Atomically publish host state outside the branch, never as a model-authored readiness marker. */
async function savePlanningRecord(record: PlanningRecord): Promise<void> {
  await writeFileAtomic(`${record.directory}${PLANNING_RECORD_EXTENSION}`, JSON.stringify(record))
}

/** A directory that may hold this repository's planning records, with its expected identity. */
interface PlanningRecordBase {
  base: string
  /** Identity every record there must name; undefined for a discovered legacy directory. */
  repository?: string
}

interface PlanningRecordFile extends PlanningRecordBase {
  file: string
}

/**
 * Every directory that may hold this repository's planning records: the one keyed
 * by its shared identity, and the legacy per-checkout directories records were
 * saved in before that, both for every registered checkout and for every
 * registered planning worktree (whose authoring checkout may already be gone).
 */
async function planningRecordBases(
  root: string,
  repository?: string,
): Promise<PlanningRecordBase[]> {
  const resolvedRepository = repository ?? (await repositoryIdentity(root))
  const home = planningHome()
  const bases = new Map<string, string | undefined>([
    [planningDirectory(resolvedRepository), resolvedRepository],
  ])
  const remember = (base: string, identity: string | undefined): void => {
    if (!bases.has(base)) {
      bases.set(base, identity)
    }
  }
  remember(planningDirectory(root), root)
  const realHome = await unlessMissing(realpath(home), resolve(home))
  // A main checkout without registrations has no legacy linked records to discover.
  // Always check locally so another repository's planning history never triggers Git.
  const entry = join(root, GIT_ENTRY)
  if ((await unlessMissing(lstat(entry)))?.isDirectory() && (await realpath(root)) === root) {
    const registrations = await unlessMissing(readdir(join(entry, "worktrees")), [])
    if (registrations.length === 0) {
      return [...bases].map(([base, identity]) => ({ base, repository: identity }))
    }
  }
  const worktrees = parseWorktreeListing(await listWorktrees(root)).map((record) => record.path)
  for (const worktree of worktrees) {
    // A planning worktree sits at <home>/<key>/<name>; its key directory holds its record.
    if (dirname(dirname(worktree)) === realHome) {
      remember(join(home, basename(dirname(worktree))), undefined)
    } else {
      remember(planningDirectory(worktree), worktree)
    }
  }
  return [...bases].map(([base, identity]) => ({ base, repository: identity }))
}

/** Record files directly inside `base`; an absent directory lists none. */
async function planningRecordFiles(location: PlanningRecordBase): Promise<PlanningRecordFile[]> {
  const entries = await unlessMissing(readdir(location.base), [])
  return entries
    .filter((entry) => entry.endsWith(PLANNING_RECORD_EXTENSION))
    .toSorted(compareCodeUnits)
    .map((file) => ({ ...location, file }))
}

/** Keep validated snapshots private: callers can and do mutate the records they receive. */
async function readCachedPlanningRecord(
  { repository, base, file }: PlanningRecordFile,
  cache: BoundedCacheScan<CachedPlanningRecord>,
  signal: AbortSignal,
): Promise<PlanningRecord> {
  const path = join(base, file)
  const key = JSON.stringify([path, repository])
  const signature = await cacheableSignature(path, "file", MAX_CACHED_PLANNING_RECORD_BYTES)
  signal.throwIfAborted()
  const cached = cache.get(key)
  if (cached !== undefined && cached.signature === signature) {
    cache.keep(key, cached)
    return structuredClone(cached.record)
  }
  const record = await readPlanningRecord(repository, base, file, signal)
  if (
    signature !== undefined &&
    signature === (await cacheableSignature(path, "file", MAX_CACHED_PLANNING_RECORD_BYTES))
  ) {
    cache.keep(key, { signature, record: structuredClone(record) })
  }
  return record
}

async function keepExistingBranchRecords(
  root: string,
  records: readonly PlanningRecord[],
): Promise<PlanningRecord[]> {
  if (records.length === 0) {
    return []
  }
  let branches: ReadonlySet<string> | undefined
  if (records.length > 1) {
    branches = await existingBranches(root, PLANNING_BRANCH_PREFIX)
  }
  if (branches !== undefined) {
    return records.filter((record) => branches.has(record.branch))
  }
  const present = await mapBounded(records, PLAN_DOCUMENT_READ_LIMIT, (record, _index, signal) =>
    branchExists(root, record.branch, signal),
  )
  return records.filter((_record, index) => present[index])
}

/**
 * Read only host-owned records at the expected paths of every checkout of this
 * repository, cross-checking Git ownership on every listing; any invalid record
 * fails closed. Only validated snapshots unchanged since reading are reused.
 */
async function listPlanningRecords(root: string): Promise<PlanningRecord[]> {
  const bases = await planningRecordBases(root)
  const listings = await mapBounded(bases, PLAN_DOCUMENT_READ_LIMIT, planningRecordFiles)
  const cache = boundedCacheScan<CachedPlanningRecord>(
    PLANNING_RECORD_CACHE_NAME,
    MAX_CACHED_PLANNING_RECORDS,
  )
  const parsed = await mapBounded(
    listings.flat(),
    PLAN_DOCUMENT_READ_LIMIT,
    (file, _index, signal) => readCachedPlanningRecord(file, cache, signal),
  )
  const records = await keepExistingBranchRecords(root, parsed)
  cache.publish()
  const seen = new Set<string>()
  return records.filter((record) => {
    if (seen.has(record.directory)) {
      return false
    }
    seen.add(record.directory)
    return true
  })
}

/**
 * Select an entire batch by branch name; a unique plan name/number is also accepted.
 * With no argument, choose among batches not yet approved (retained branches stay
 * listed after approval); only when none is pending do approved batches remain
 * candidates, so a lone approved batch still reports its idempotent approval.
 * @throws {Error} Unless exactly one batch matches: without an argument naming the
 * candidates, otherwise naming the unmatched argument and every batch, or the
 * ambiguous argument and only the batches it matches.
 */
function selectPlanningRecord(records: PlanningRecord[], arg: string): PlanningRecord {
  if (!arg) {
    const pending = records.filter((record) => !record.approvedOid)
    let choice2: PlanningRecord[]
    if (pending.length === 0) {
      choice2 = records
    } else {
      choice2 = pending
    }
    const candidates = choice2
    if (candidates.length !== 1) {
      throw new Error(`select one planning branch: ${branchList(candidates) || "none available"}`)
    }
    return candidates[0]
  }
  const matches = records.filter(
    (record) =>
      record.branch === arg ||
      record.branch === `${PLANNING_BRANCH_PREFIX}${arg}` ||
      record.plans.some((plan) => plan.slug === arg || matchesPlanNumber(plan.slug, arg)),
  )
  if (matches.length === 0) {
    throw new Error(
      `no planning batch matches '${arg}'; available: ${branchList(records) || "none"}`,
    )
  }
  if (matches.length > 1) {
    throw new Error(`'${arg}' matches several planning batches: ${branchList(matches)}`)
  }
  return matches[0]
}

/** Comma-separated branch names of `records`, empty when there are none. */
function branchList(records: readonly PlanningRecord[]): string {
  return records.map((record) => record.branch).join(", ")
}

export type { PlanningRecordBase }
export {
  listPlanningRecords,
  MAX_CACHED_PLANNING_RECORD_BYTES,
  planningCheckouts,
  planningRecordBases,
  savePlanningRecord,
  selectPlanningRecord,
}

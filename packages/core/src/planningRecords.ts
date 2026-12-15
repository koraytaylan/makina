/** Host-owned planning records: their state paths, reading, validation of their shape and location, listing and batch selection. */
import { lstat, readdir, readFile, realpath } from "node:fs/promises"
import { basename, dirname, join, resolve } from "node:path"
import { PLANNING_BRANCH_PREFIX } from "./checkpoint.ts"
import { compareCodeUnits } from "./compare.ts"
import { errorMessage } from "./errorMessage.ts"
import { pathPresent, unlessMissing, writeFileAtomic } from "./fsPath.ts"
import { branchExists, existingBranches } from "./gitRepository.ts"
import { listWorktrees, parseWorktreeListing } from "./gitWorktree.ts"
import { parseJsonTextOrError } from "./jsonSpans.ts"
import { planDirectoryPattern } from "./patterns.ts"
import { matchesPlanNumber } from "./planNumbers.ts"
import type { PlanningRecord } from "./planningTypes.ts"
import { isOptionalString, isPlainRecord } from "./record.ts"
import { makinaStateHome, repoKey, repositoryIdentity } from "./stateHome.ts"

/** Extension of a host-owned planning record beside its planning worktree. */
const PLANNING_RECORD_EXTENSION = ".json"

/** Root of every repository's persistent planning worktrees and records. */
function planningHome(): string {
  return join(makinaStateHome(), "planning")
}

/**
 * Persistent planning worktrees and records of the repository identified by
 * `repository` (see {@link repositoryIdentity}); legacy external drafts are never consumed.
 */
function planningDirectory(repository: string): string {
  return join(planningHome(), repoKey(repository))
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

/**
 * Whether a planning record read from `file` in the planning directory `base`
 * belongs exactly there: it names this repository identity `repository` (its
 * `repository` field, or its checkout `root` for a record saved before records
 * were keyed by repository), the worktree beside the record file and the
 * `plans/<name>` branch that file name implies.
 */
function planningRecordAtLocation(
  repository: string,
  base: string,
  file: string,
  record: { repository?: unknown; root?: unknown; directory?: unknown; branch?: unknown },
): boolean {
  const name = file.slice(0, -PLANNING_RECORD_EXTENSION.length)
  return (
    (record.repository ?? record.root) === repository &&
    record.directory === join(base, name) &&
    record.branch === `${PLANNING_BRANCH_PREFIX}${name}`
  )
}

/** The shape defect of one parsed plan brief in a record, if any. */
function recordBriefIssue(raw: unknown, index: number): string | undefined {
  if (!isPlainRecord(raw)) {
    return `plan ${index + 1} is not an object`
  }
  const { slug, objective, dependsOn } = raw
  if (typeof slug !== "string" || !planDirectoryPattern.test(slug)) {
    return `plan ${index + 1} is not a numbered plan slug`
  }
  if (typeof objective !== "string") {
    return `plan ${slug} has no objective`
  }
  if (!Array.isArray(dependsOn) || dependsOn.some((name) => typeof name !== "string")) {
    return `plan ${slug} dependencies are not plan names`
  }
  return undefined
}

/** The shape defect of a parsed planning record, if any; location is checked separately. */
function recordShapeIssue(record: Record<string, unknown>): string | undefined {
  const required = ["branch", "root", "directory", "baseBranch", "baseOid"]
  const missing = required.find((field) => typeof record[field] !== "string")
  if (missing) {
    return `${missing} is not a string`
  }
  const optional = ["repository", "readyOid", "approvedOid"]
  const malformed = optional.find((field) => !isOptionalString(record[field]))
  if (malformed) {
    return `${malformed} is not a string`
  }
  if (!Array.isArray(record.plans)) {
    return "plans is not an array"
  }
  return record.plans.map(recordBriefIssue).find((issue) => issue !== undefined)
}

/**
 * Read and validate one host-owned planning record from `file` in `base`. With a
 * `repository`, the record must name that identity; without one (a legacy
 * directory discovered through its planning worktree), the record's own
 * identity must be the one whose planning directory is `base`.
 * @throws {Error} `invalid planning record <file>: <cause>` for unreadable JSON, a
 * malformed shape, or a record that does not belong at its location.
 */
async function readPlanningRecord(
  repository: string | undefined,
  base: string,
  file: string,
): Promise<PlanningRecord> {
  const text = await readFile(join(base, file), "utf8")
  try {
    const parsed = parseJsonTextOrError(text)
    if ("error" in parsed) {
      throw parsed.error
    }
    if (!isPlainRecord(parsed.value)) {
      throw new Error("record is not an object")
    }
    const record = parsed.value
    const shape = recordShapeIssue(record)
    if (shape) {
      throw new Error(shape)
    }
    const expected = repository ?? String(record.repository ?? record.root)
    if (repository === undefined && planningDirectory(expected) !== base) {
      throw new Error("record does not belong to this planning directory")
    }
    if (!planningRecordAtLocation(expected, base, file, record)) {
      throw new Error("record does not match its location, repository or branch")
    }
    return record as unknown as PlanningRecord
  } catch (error) {
    throw new Error(`invalid planning record ${file}: ${errorMessage(error)}`, { cause: error })
  }
}

/** A directory that may hold this repository's planning records, with its expected identity. */
interface PlanningRecordBase {
  base: string
  /** Identity every record there must name; undefined for a discovered legacy directory. */
  repository?: string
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
  const sharedKey = repoKey(resolvedRepository)
  const ownKey = repoKey(root)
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
  const homeEntries = await unlessMissing(readdir(home, { withFileTypes: true }), [])
  const hasOtherDirectories = homeEntries.some(
    (entry) => entry.name !== sharedKey && entry.name !== ownKey,
  )
  if (!hasOtherDirectories) {
    const dotGit = await unlessMissing(lstat(join(root, ".git")))
    if (dotGit?.isDirectory()) {
      const worktreeRegistrations = await unlessMissing(
        readdir(join(root, ".git", "worktrees")),
        [],
      )
      if (worktreeRegistrations.length === 0) {
        return [...bases].map(([base, identity]) => ({ base, repository: identity }))
      }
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
async function planningRecordFiles(base: string): Promise<string[]> {
  const entries = await unlessMissing(readdir(base), [])
  return entries
    .filter((entry) => entry.endsWith(PLANNING_RECORD_EXTENSION))
    .toSorted(compareCodeUnits)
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
  const present = await Promise.all(records.map((record) => branchExists(root, record.branch)))
  return records.filter((_record, index) => present[index])
}

/**
 * Read only host-owned records at the expected paths of every checkout of this
 * repository, cross-checking Git ownership; any invalid record fails closed.
 */
async function listPlanningRecords(root: string): Promise<PlanningRecord[]> {
  const bases = await planningRecordBases(root)
  const parsed = (
    await Promise.all(
      bases.map(async ({ base, repository }) =>
        Promise.all(
          (
            await planningRecordFiles(base)
          ).map((file) => readPlanningRecord(repository, base, file)),
        ),
      ),
    )
  ).flat()
  const records = await keepExistingBranchRecords(root, parsed)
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
  PLANNING_RECORD_EXTENSION,
  planningCheckouts,
  planningDirectory,
  planningHome,
  planningRecordAtLocation,
  planningRecordBases,
  readPlanningRecord,
  savePlanningRecord,
  selectPlanningRecord,
}

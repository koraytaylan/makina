import { mkdir, readdir, readFile, realpath } from "node:fs/promises"
import { basename, dirname, join, resolve } from "node:path"
import { PLANNING_BRANCH_PREFIX } from "./checkpoint.ts"
import { compareCodeUnits } from "./compare.ts"
import { loadFactoryConfig } from "./config.ts"
import { errorMessage } from "./errorMessage.ts"
import { executionBaselineIssues } from "./executionBaseline.ts"
import { executionIssue, planRecordPrefix } from "./executionContract.ts"
import { runExecutionChecks } from "./executionWitness.ts"
import { runPlanPreflight } from "./feasibilityPreflight.ts"
import { feasibilityIssue } from "./feasibilitySection.ts"
import { isAbsentPathError, lstatIfPresent, unlessMissing, writeFileAtomic } from "./fsPath.ts"
import { git, gitOk, WITHOUT_HOOKS } from "./git.ts"
import { branchExists, checkoutAt, isAncestor, resolveRevision, revParse } from "./gitRepository.ts"
import { diffNameOnly } from "./gitStatus.ts"
import {
  listWorktrees,
  parseWorktreeListing,
  serializedWorktree,
  withDisposableScratchCheckout,
} from "./gitWorktree.ts"
import { parseJsonTextOrError } from "./jsonSpans.ts"
import { logCheckoutCleanup } from "./lifecycle.ts"
import { noop } from "./noop.ts"
import { PLAN_NUMBER_WIDTH, planDirectoryPattern } from "./patterns.ts"
import { loadPlan, validatePlan } from "./plan.ts"
import { verificationIssue } from "./planChecks.ts"
import {
  existingPlans,
  formatPlanNumber,
  matchesPlanNumber,
  nextPlanNumber,
} from "./planNumbers.ts"
import type { PlanBrief, PlanningRecord } from "./planningTypes.ts"
import { PLAN_RECORDS_ROOT, planDirPath, planRecordDir, relativeInside } from "./planPaths.ts"
import { verifyPlanRecordReadiness } from "./planRecord.ts"
import { gatedTaskIssue } from "./planTask.ts"
import { isOptionalString, isPlainRecord } from "./record.ts"
import { executionPathVariables } from "./runShell.ts"
import { foldSequentially, forEachSequentially, REPEAT, repeatSequentially } from "./sequential.ts"
import { makinaStateHome, repoKey, repositoryIdentity } from "./stateHome.ts"
import { readPlanStatusMarker } from "./status.ts"
import { toolchainIssues } from "./toolchains.ts"
import type { FactoryConfig, Plan } from "./types.ts"

const MAX_SLUG_WORDS = 3
const PUBLISHED_PLANS_PREFIX = `${PLAN_RECORDS_ROOT}/`
const slugPattern = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/u
/** Extension of a host-owned planning record beside its planning worktree. */
const PLANNING_RECORD_EXTENSION = ".json"
/** The `git ls-tree` entry prefix of a directory (a tree object). */
const TREE_ENTRY_PREFIX = "040000 tree "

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

/** Refuse unsafe names before creating Git refs, directories, or model sessions. */
function validatePlanningSlug(slug: string): void {
  if (!slugPattern.test(slug) || slug.split("-").length > MAX_SLUG_WORDS) {
    throw new Error("planning slug must contain one to three lowercase hyphen-separated words")
  }
}

/**
 * Check one untrusted model-supplied brief's shape, naming the offending plan, so a
 * malformed request fails with a correctable message before any branch or model spend.
 */
function planBrief(raw: unknown, index: number): PlanBrief {
  if (!isPlainRecord(raw)) {
    throw new Error(`plan brief ${index + 1} must be an object with slug, objective and dependsOn`)
  }
  const { slug, objective, dependsOn } = raw
  if (typeof slug !== "string" || !slugPattern.test(slug)) {
    throw new Error(`plan brief ${index + 1}: plan slugs must be lowercase hyphen-separated words`)
  }
  if (typeof objective !== "string" || !objective.trim()) {
    throw new Error(`plan ${slug}: objective must be a nonempty scope`)
  }
  if (!Array.isArray(dependsOn) || dependsOn.some((name) => typeof name !== "string")) {
    throw new Error(`plan ${slug}: dependsOn must be an array of plan names`)
  }
  if (new Set(dependsOn).size !== dependsOn.length) {
    throw new Error(`plan ${slug}: dependsOn must not repeat a dependency`)
  }
  return { slug, objective, dependsOn: dependsOn as string[] }
}

/** A plan name a planning batch reserves, with the batch's branch and approval state. */
interface ReservedPlanName {
  name: string
  branch: string
  approved: boolean
}

/**
 * Every plan name the listed planning batches reserve, approved batches included:
 * retained branches stay listed after approval, so their numbers stay reserved even
 * where the checkout being numbered is not the base branch that received them.
 */
function reservedPlanNames(records: readonly PlanningRecord[]): ReservedPlanName[] {
  return records.flatMap((record) =>
    record.plans.map(
      (plan): ReservedPlanName => ({
        name: plan.slug,
        branch: record.branch,
        approved: record.approvedOid !== undefined,
      }),
    ),
  )
}

/**
 * Validate a proposed multi-plan DAG, then reserve canonical numeric plan names.
 * @param reserved Plan names already holding their numbers (published or reserved
 * by a planning batch); dependencies on them resolve without a brief.
 */
function numberPlanBriefs(input: unknown, reserved: string[]): PlanBrief[] {
  if (!Array.isArray(input)) {
    throw new Error("plans must be an array of plan briefs")
  }
  if (input.length === 0) {
    throw new Error("at least one plan is required")
  }
  const briefs = input.map(planBrief)
  const names = new Set<string>()
  for (const brief of briefs) {
    if (names.has(brief.slug)) {
      throw new Error(`plan ${brief.slug}: plan slugs must be unique`)
    }
    names.add(brief.slug)
  }
  const resolved = new Set(reserved)
  const visiting = new Set<string>()
  const visit = (name: string): void => {
    if (resolved.has(name)) {
      return
    }
    if (visiting.has(name)) {
      throw new Error("cyclic plan dependencies")
    }
    const brief = briefs.find((candidate) => candidate.slug === name)
    if (!brief) {
      throw new Error(`unknown plan dependency: ${name}`)
    }
    visiting.add(name)
    for (const dependency of brief.dependsOn) {
      visit(dependency)
    }
    visiting.delete(name)
    resolved.add(name)
  }
  for (const name of names) {
    visit(name)
  }
  // Format every reserved number before returning, so a batch that would pass the
  // four-digit ceiling is refused before any branch, worktree or record exists.
  const first = Number(nextPlanNumber(reserved))
  const mapping = new Map(
    briefs.map((brief, index) => [brief.slug, `${formatPlanNumber(first + index)}-${brief.slug}`]),
  )
  return briefs.map((brief) => ({
    ...brief,
    slug: mapping.get(brief.slug) ?? brief.slug,
    dependsOn: brief.dependsOn.map((name) => mapping.get(name) ?? name),
  }))
}

/** Create a dedicated branch without switching or writing into the user's checkout. */
async function createPlanningBranch(
  root: string,
  slug: string,
  baseBranch: string,
  briefs: unknown,
): Promise<PlanningRecord> {
  validatePlanningSlug(slug)
  const repository = await repositoryIdentity(root)
  const baseOid = await revParse(root, `refs/heads/${baseBranch}`)
  await validateBaseTree(root, baseOid)
  const published = await publishedPlans(root, baseOid)
  const records = await listPlanningRecords(root)
  const plans = numberPlanBriefs(briefs, [
    ...published,
    ...reservedPlanNames(records).map((reserved) => reserved.name),
  ])
  const branch = await claimPlanningBranch(root, slug, baseOid)
  const directory = join(planningDirectory(repository), branch.slice(PLANNING_BRANCH_PREFIX.length))
  const record: PlanningRecord = {
    branch,
    root,
    repository,
    directory,
    baseBranch,
    baseOid,
    plans,
  }
  let attached = false
  try {
    await mkdir(dirname(directory), { recursive: true })
    // Hooks are disabled so a post-checkout hook cannot dirty the host-owned planning checkout.
    await serializedWorktree(() =>
      gitOk(root, [...WITHOUT_HOOKS, "worktree", "add", directory, branch]),
    )
    attached = true
    await safePlanningParents(directory, PLAN_RECORDS_ROOT)
    await savePlanningRecord(record)
  } catch (error) {
    await discardUnrecordedBranch(root, record, attached)
    throw error
  }
  return record
}

/**
 * Atomically claim the first free `plans/<slug>[-N]` branch at `baseOid`. Names in
 * the `taken` snapshot (by default the current `plans/` branches) are skipped, and
 * each candidate is created with a create-only `update-ref` (the all-zero old value
 * fails when the ref exists), so a concurrent process that claimed the name after
 * the snapshot is never overwritten: the claim moves on to the next suffix. Any
 * other failure propagates. The returned branch was created by this call alone.
 */
async function claimPlanningBranch(
  root: string,
  slug: string,
  baseOid: string,
  taken?: ReadonlySet<string>,
): Promise<string> {
  const snapshot = taken ?? (await planningBranchNames(root))
  // The all-zero object name of the repository's hash format (SHA-1 or SHA-256).
  const absent = "0".repeat(baseOid.length)
  // Attempt 0 is the bare slug; attempt N > 0 is the `-${N + 1}` suffix.
  return await repeatSequentially(async (attempt) => {
    let choice: string
    if (attempt === 0) {
      choice = ""
    } else {
      choice = `-${attempt + 1}`
    }
    const branch = `${PLANNING_BRANCH_PREFIX}${slug}${choice}`
    if (snapshot.has(branch)) {
      return REPEAT
    }
    const claim = await git(root, ["update-ref", `refs/heads/${branch}`, baseOid, absent])
    if (claim.code === 0) {
      return branch
    }
    // Only a name another process now holds advances the suffix; a ref that still does
    // not exist means the claim failed for a real reason, which must not be masked.
    if (await branchExists(root, branch)) {
      return REPEAT
    }
    throw new Error(`cannot create planning branch ${branch}: ${claim.stderr.trim()}`)
  })
}

/** Current `plans/` branch names, used to skip names that are certainly taken. */
async function planningBranchNames(root: string): Promise<Set<string>> {
  // `strip=2` always yields the exact `plans/...` name; `short` turns into `heads/plans/...`
  // when a tag or remote ref shares the name, which would hide the existing branch.
  return new Set(
    (
      await gitOk(root, [
        "for-each-ref",
        "--format=%(refname:strip=2)",
        `refs/heads/${PLANNING_BRANCH_PREFIX}`,
      ])
    )
      .trim()
      .split("\n"),
  )
}

/**
 * Best-effort removal of a planning branch and worktree whose record was never
 * published: nothing could list, approve or clean them up, and a retry would
 * otherwise take a suffixed name. Only a branch this attempt claimed with
 * {@link claimPlanningBranch} reaches here, so a concurrent process's branch of
 * the same name is never a candidate. The worktree is removed only when this
 * attempt attached it, and the branch is deleted only while it still points at
 * the planning baseline (an atomic compare-and-delete), so no planning commit is
 * lost. Cleanup failures never replace the original error.
 */
async function discardUnrecordedBranch(
  root: string,
  record: PlanningRecord,
  attached: boolean,
): Promise<void> {
  await serializedWorktree(async () => {
    if (attached) {
      await gitOk(root, ["worktree", "remove", "--force", record.directory]).catch(noop)
    }
    await gitOk(root, ["worktree", "prune"]).catch(noop)
  })
  await gitOk(root, ["update-ref", "-d", `refs/heads/${record.branch}`, record.baseOid]).catch(noop)
}

/**
 * Plan directories published at `oid`. An absent plans directory lists nothing,
 * while any real Git failure propagates, so numbering never treats an unreadable
 * tree as empty and reserves numbers that collide with published plans.
 */
async function publishedPlans(root: string, oid: string): Promise<string[]> {
  const listing = await gitOk(root, [
    "ls-tree",
    "--full-tree",
    "--name-only",
    "-z",
    oid,
    "--",
    PUBLISHED_PLANS_PREFIX,
  ])
  return listing
    .split("\0")
    .filter((path) => path.startsWith(PUBLISHED_PLANS_PREFIX))
    .map((path) => path.slice(PUBLISHED_PLANS_PREFIX.length))
    .filter((name) => planDirectoryPattern.test(name))
}

/** Whether every path lies inside one of the batch's assigned plan directories. */
function confinedToBatchPlans(record: PlanningRecord, paths: readonly string[]): boolean {
  return paths.every((path) =>
    record.plans.some((plan) => path.startsWith(`${planRecordDir(plan.slug)}/`)),
  )
}

/**
 * Require every existing component of the plan records root at `oid` to be a tree,
 * walking {@link PLAN_RECORDS_ROOT} one segment at a time; the first absent segment
 * ends the check because the planning branch creates the rest.
 */
async function validateBaseTree(root: string, oid: string): Promise<void> {
  await foldSequentially<string, string | undefined>(
    PLAN_RECORDS_ROOT.split("/"),
    "",
    async (parent, segment) => {
      if (parent === undefined) {
        return
      }
      let tree: string
      if (parent) {
        tree = `${oid}:${parent}`
      } else {
        tree = oid
      }
      let path: string
      if (parent) {
        path = `${parent}/${segment}`
      } else {
        path = segment
      }
      const entry = await gitOk(root, ["ls-tree", tree, "--", segment])
      if (!entry) {
        return
      }
      if (!entry.startsWith(TREE_ENTRY_PREFIX)) {
        throw new Error(`unsafe planning directory: ${path}`)
      }
      return path
    },
  )
}

/** Atomically publish host state outside the branch, never as a model-authored readiness marker. */
async function savePlanningRecord(record: PlanningRecord): Promise<void> {
  await writeFileAtomic(`${record.directory}${PLANNING_RECORD_EXTENSION}`, JSON.stringify(record))
}

/** Reject symlink ancestors before giving workers write access to exact plan paths. */
async function safePlanningParents(root: string, path: string): Promise<void> {
  let current = root
  const parents = path.split("/").map((component) => {
    current = join(current, component)
    return current
  })
  await Promise.all(
    parents.map(async (parent) => {
      const info = await lstatIfPresent(parent)
      if (info && (!info.isDirectory() || info.isSymbolicLink())) {
        throw new Error(`unsafe planning directory: ${parent}`)
      }
    }),
  )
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
async function planningRecordBases(root: string): Promise<PlanningRecordBase[]> {
  const repository = await repositoryIdentity(root)
  const worktrees = parseWorktreeListing(await listWorktrees(root)).map((record) => record.path)
  const home = planningHome()
  const realHome = await realpath(home).catch(() => resolve(home))
  const bases = new Map<string, string | undefined>([[planningDirectory(repository), repository]])
  const remember = (base: string, identity: string | undefined): void => {
    if (!bases.has(base)) {
      bases.set(base, identity)
    }
  }
  remember(planningDirectory(root), root)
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

/**
 * Read only host-owned records at the expected paths of every checkout of this
 * repository, cross-checking Git ownership; any invalid record fails closed.
 */
async function listPlanningRecords(root: string): Promise<PlanningRecord[]> {
  const bases = await planningRecordBases(root)
  const records = await Promise.all(
    bases.map(async ({ base, repository }) =>
      Promise.all(
        (await planningRecordFiles(base)).map(async (file) => {
          const record = await readPlanningRecord(repository, base, file)
          if (await branchExists(root, record.branch)) {
            return record
          }
        }),
      ),
    ),
  )
  const seen = new Set<string>()
  return records.flat().filter((record): record is PlanningRecord => {
    if (!record || seen.has(record.directory)) {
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

/** Order-insensitive equality of two plan dependency lists. */
function sameDependencies(left: readonly string[], right: readonly string[]): boolean {
  return JSON.stringify([...left].sort()) === JSON.stringify([...right].sort())
}

/**
 * Validate every plan plus the cross-plan DAG against the agreed batch scope.
 * @param stagedSquash Set only for approval's staged squash merge before its commit:
 * it skips the base..HEAD branch-diff confinement (the caller already confined the
 * staged paths) and passes no checkout to initialPlanningIssues, so planRecordPrefix
 * fixture ownership and executionBaselineIssues are not judged against an
 * uncommitted index; approvalPreflight revalidates them against the committed HEAD.
 */
async function validatePlanningRecord(record: PlanningRecord, stagedSquash = false): Promise<void> {
  const config = await loadFactoryConfig(record.root)
  await Promise.all(
    record.plans.map(async (brief) => {
      const { plan, issues } = await validatePlan(planDirPath(record.directory, brief.slug))
      if (!plan) {
        throw new Error(`invalid plan ${brief.slug}: ${issues.join("; ")}`)
      }
      // The second approval check runs on a staged squash merge before its commit;
      // approvalPreflight revalidates executable sources against that committed HEAD.
      let choice3: string | undefined
      if (stagedSquash) {
        choice3 = undefined
      } else {
        choice3 = record.directory
      }
      const initialIssues = await initialPlanningIssues(plan, config, choice3)
      if (initialIssues.length > 0) {
        throw new Error(initialIssues.join("\n"))
      }
      if (!sameDependencies(plan.dependsOn, brief.dependsOn)) {
        throw new Error(`plan dependencies changed: ${brief.slug}`)
      }
    }),
  )
  if (stagedSquash) {
    return
  }
  const paths = await diffNameOnly(record.directory, [record.baseOid, "HEAD"])
  if (!confinedToBatchPlans(record, paths)) {
    throw new Error("planning branch changed files outside its assigned plans")
  }
}

/**
 * Authoring cannot fabricate execution progress or pre-complete future
 * implementation. When the checkout is supplied, also reject execution-witness
 * sources and fixtures that do not exist at the baseline they claim to prove,
 * returning every static issue in one pass instead of one per authoring round.
 */
async function initialPlanningIssues(
  plan: Plan,
  config?: FactoryConfig,
  root?: string,
): Promise<string[]> {
  const issues: string[] = []
  if (
    plan.status !== "todo" ||
    plan.tasks.some((task) => task.status !== "todo" || task.mergedAs)
  ) {
    issues.push(`new plan ${plan.slug} must have todo tasks and no landing evidence`)
  }
  if ((await readPlanStatusMarker(plan.dir)) !== "todo") {
    issues.push(`new plan ${plan.slug} STATUS.md must declare status: todo`)
  }
  if (!plan.checks?.length) {
    issues.push(`new plan ${plan.slug} PLAN.md must declare integration checks in frontmatter`)
  }
  const gated = gatedTaskIssue(plan)
  if (gated) {
    issues.push(gated)
  }
  const missing = plan.tasks.find((task) => !task.checks?.length)
  if (missing) {
    issues.push(
      `task '${missing.id}' must declare approved lightweight checks in frontmatter; shell access is unavailable to developers/reviewers`,
    )
  }
  const feasibility = feasibilityIssue(plan)
  if (feasibility) {
    issues.push(feasibility)
  }
  // With a checkout, judge fixture ownership where the record actually lives.
  let choice4: string | undefined
  if (root) {
    choice4 = await planRecordPrefix(root, plan)
  } else {
    choice4 = undefined
  }
  const execution = executionIssue(plan, choice4)
  if (execution) {
    issues.push(execution)
  }
  if (root) {
    issues.push(...(await executionBaselineIssues(root, plan)))
  }
  let verification: string | undefined
  if (config) {
    verification = verificationIssue(plan, config)
  } else {
    verification = undefined
  }
  if (verification) {
    issues.push(verification)
  }
  // The login PATH roles and gates use, so a declared toolchain resolves where the run will need it.
  issues.push(...(await toolchainIssues(plan, config, await executionPathVariables())))
  return [...new Set(issues)]
}

/** Progress and cancellation for a long approval proof run. */
interface ApprovalOptions {
  /** Milestones and proof evidence; cleanup failures are reported here, never thrown over the outcome. */
  log?: (message: string) => void
  /** Cancels preflight and execution witnesses; nothing lands once it is aborted. */
  signal?: AbortSignal
}

/** Subject of the host's approval commit, which also identifies an unrecorded landing. */
function approvalSubject(record: PlanningRecord): string {
  return `docs(plans): approve ${record.branch}`
}

/** Squash a reviewed batch on the configured base, preserving its branch and all worker commits. */
async function approvePlanningBranch(
  root: string,
  arg: string,
  options: ApprovalOptions = {},
): Promise<string> {
  const { log = noop, signal } = options
  signal?.throwIfAborted()
  const record = selectPlanningRecord(await listPlanningRecords(root), arg)
  if (
    !record.readyOid ||
    record.readyOid !== (await revParse(root, `refs/heads/${record.branch}`))
  ) {
    throw new Error("planning branch is not independently reviewed at its current commit")
  }
  const { readyOid } = record
  if (record.approvedOid) {
    if (!(await isAncestor(root, record.approvedOid, `refs/heads/${record.baseBranch}`))) {
      throw new Error("previous approval is no longer reachable from the configured base branch")
    }
    return alreadyApproved(record, record.approvedOid)
  }
  // A landing whose record write was interrupted is recorded, never squashed a second time.
  const landed = await unrecordedLanding(root, record, readyOid)
  if (landed) {
    record.approvedOid = landed
    await savePlanningRecord(record)
    log(`recorded interrupted approval of ${record.branch} as ${landed}`)
    return alreadyApproved(record, landed)
  }
  await assertApprovalPreconditions(root, record)
  // Factory settings come from the invoking checkout, which holds the base branch; the
  // linked checkout that authored the batch may differ or no longer exist.
  await validatePlanningRecord({ ...record, root })
  const base = await revParse(root, "HEAD")
  // The squash diffs against merge-base(base, readyOid); on a base rewritten below the
  // reviewed baseline that would re-apply dropped non-plan commits, so refuse it here.
  if (!(await isAncestor(root, record.baseOid, base))) {
    throw new Error(
      "configured base branch no longer contains the planning baseline; re-review the batch against the current base",
    )
  }
  return await withApprovalCheckout(root, base, log, (directory) =>
    landApproval({ root, record, readyOid, base, directory, log, signal }),
  )
}

/** One approval attempt inside its disposable checkout of the base commit. */
interface ApprovalLanding {
  root: string
  record: PlanningRecord
  readyOid: string
  base: string
  directory: string
  log: (message: string) => void
  signal?: AbortSignal
}

/**
 * Squash, validate, commit and prove the batch in the approval checkout, then
 * fast-forward the unchanged base checkout to it and record the verified landing.
 */
async function landApproval(landing: ApprovalLanding): Promise<string> {
  const { root, record, base, directory, log, signal } = landing
  const oid = await commitApproval(landing)
  await approvalPreflight(record, directory, log, signal)
  signal?.throwIfAborted()
  if ((await revParse(directory, "HEAD")) !== oid) {
    throw new Error("approval proofs moved the approval commit; nothing landed")
  }
  if (!(await checkoutAt(root, { branch: record.baseBranch, head: base }))) {
    throw new Error("base checkout changed during approval; nothing landed")
  }
  await gitOk(root, ["merge", "--ff-only", oid])
  if ((await revParse(root, `refs/heads/${record.baseBranch}`)) !== oid) {
    throw new Error(
      `approval landing could not be verified on ${record.baseBranch}; expected ${oid}`,
    )
  }
  record.approvedOid = oid
  await savePlanningRecord(record)
  return `Approved ${record.branch}: squash-merged ${record.plans.length} plan(s) into ${record.baseBranch} as ${oid}; planning branch retained; implementation not started.`
}

/**
 * Squash the reviewed commit onto the base in the approval checkout, validate the
 * staged batch, and commit it without hooks; returns the approval commit only when
 * it carries exactly the reviewed plan trees.
 * @throws {Error} On a conflict, out-of-scope or invalid staging, a number collision,
 * an unpublished dependency, or a commit that differs from the reviewed plans.
 */
async function commitApproval(landing: ApprovalLanding): Promise<string> {
  const { root, record, readyOid, base, directory } = landing
  const merged = await git(directory, ["merge", "--squash", readyOid])
  if (merged.code !== 0) {
    throw new Error(
      `approval conflicts with ${record.baseBranch}: ${merged.stderr || merged.stdout}`,
    )
  }
  // The approval commit may carry only the reviewed plan files, whatever the merge base.
  const staged = await diffNameOnly(directory, ["--cached", base])
  if (staged.length === 0) {
    throw new Error(
      `approval squash stages no plan changes on ${record.baseBranch}; nothing landed`,
    )
  }
  if (!confinedToBatchPlans(record, staged)) {
    throw new Error(
      `approval squash would change files outside the batch's plans on ${record.baseBranch}; nothing landed`,
    )
  }
  await validatePlanningRecord({ ...record, root, directory }, true)
  // Duplicate numeric identities across independently authored batches fail closed.
  const allPlans = await existingPlans(directory)
  const numbers = allPlans.map((name) => name.slice(0, PLAN_NUMBER_WIDTH))
  if (new Set(numbers).size !== numbers.length) {
    throw new Error("plan numbers collide with the base branch; renumber and re-review the batch")
  }
  requirePublishedDependencies(record, allPlans)
  // Hooks are disabled so nothing can rewrite the validated plans or the subject that
  // identifies an interrupted landing between this validation and the commit.
  await gitOk(directory, [...WITHOUT_HOOKS, "commit", "-m", approvalSubject(record)])
  const oid = await revParse(directory, "HEAD")
  // Defence in depth: land only a commit carrying exactly the reviewed plan trees, the
  // same evidence that later recognises it as this batch's approval.
  if (!(await isRecordedLanding(directory, record, readyOid, { oid, parent: base }))) {
    throw new Error(
      `approval commit does not carry exactly the reviewed plans on ${record.baseBranch}; nothing landed`,
    )
  }
  return oid
}

function alreadyApproved(record: PlanningRecord, oid: string): string {
  return `Already approved ${record.branch} as ${oid}; planning branch retained; implementation not started.`
}

/**
 * Refuse to publish a plan whose prerequisite exists only on another unapproved
 * planning branch: it must already be on the base or land in this same batch.
 * @throws {Error} Naming the first dangling dependency, before the approval commit.
 */
function requirePublishedDependencies(record: PlanningRecord, published: string[]): void {
  const available = new Set(published)
  for (const plan of record.plans) {
    const missing = plan.dependsOn.find((dependency) => !available.has(dependency))
    if (missing) {
      throw new Error(
        `plan ${plan.slug} depends on ${missing}, which is not on ${record.baseBranch}; approve the planning branch that owns it first`,
      )
    }
  }
}

/**
 * Find this batch's approval commit already on the base branch's first-parent history
 * after `baseOid`, for a landing whose record write was lost. Only the host's exact
 * subject, a parent without any of the batch's plans, a diff confined to those plans,
 * and plan trees identical to the reviewed commit identify it; content that reached
 * the base by any other route is not accepted as this approval.
 */
async function unrecordedLanding(
  root: string,
  record: PlanningRecord,
  readyOid: string,
): Promise<string | undefined> {
  // A failed history read throws with Git's diagnostics; it never reads as "not landed".
  const history = await gitOk(root, [
    "log",
    "--first-parent",
    "--format=%H %P%x00%s",
    `refs/heads/${record.baseBranch}`,
    `^${record.baseOid}`,
  ])
  const subject = approvalSubject(record)
  const candidates = history
    .split("\n")
    .map((line) => line.split("\0"))
    .filter(([, title]) => title === subject)
    .map(([ids]) => {
      const [oid, parent = ""] = ids.split(" ")
      return { oid, parent }
    })
    .filter((candidate) => candidate.parent !== "")
  const verdicts = await Promise.all(
    candidates.map((candidate) => isRecordedLanding(root, record, readyOid, candidate)),
  )
  return candidates.find((_, index) => verdicts[index])?.oid
}

async function isRecordedLanding(
  root: string,
  record: PlanningRecord,
  readyOid: string,
  { oid, parent }: { oid: string; parent: string },
): Promise<boolean> {
  const paths = await diffNameOnly(root, [parent, oid])
  if (paths.length === 0 || !confinedToBatchPlans(record, paths)) {
    return false
  }
  const trees = await Promise.all(
    record.plans.map(async (plan) => {
      const path = planRecordDir(plan.slug)
      const [landed, reviewed, previous] = await Promise.all(
        [oid, readyOid, parent].map((commit) => resolveRevision(root, `${commit}:${path}`)),
      )
      return landed !== undefined && landed === reviewed && previous === undefined
    }),
  )
  return trees.every(Boolean)
}

/**
 * Run approval or legacy-publication proofs in a host-owned disposable worktree of
 * `ref` that may commit. Checkout hooks are disabled so they cannot provision
 * dependencies and hide a missing approved setup route. Cleanup always force-removes
 * the worktree, deletes its directory, prunes registration and deletes its unique
 * build directory; a cleanup failure is logged and never replaces the outcome.
 */
async function withApprovalCheckout<T>(
  root: string,
  ref: string,
  log: (message: string) => void,
  work: (directory: string) => Promise<T>,
): Promise<T> {
  return await withDisposableScratchCheckout(
    root,
    { ref, name: "approval", onCleanupFailure: logCheckoutCleanup("approval", log) },
    work,
  )
}

/**
 * Prove a committed plan in an approval checkout: committed records, preflight, and
 * (when required or declared) fresh-checkout execution witnesses. Legacy drafts
 * without execution checks remain publishable, so the planning path requires them
 * explicitly.
 */
async function proveApprovalReadiness(
  directory: string,
  plan: Plan,
  log: (message: string) => void,
  options: { requireExecutionChecks: boolean; signal?: AbortSignal },
): Promise<void> {
  const { requireExecutionChecks, signal } = options
  await verifyPlanRecordReadiness(directory, plan)
  await runPlanPreflight(plan, directory, log, signal)
  if (requireExecutionChecks || plan.executionChecks) {
    await runExecutionChecks(directory, plan, log, { signal })
  }
}

/**
 * Whether `directory` lies strictly inside the planning home and resolves to the
 * same place beneath the canonical home: symlinks among the home's own ancestors
 * (a symlinked `$HOME` or `XDG_STATE_HOME`, macOS `/var`) are accepted, while a
 * symlinked key directory or worktree below the home is refused. Throws a restore
 * instruction naming `branch` when the checkout is provably absent, and rethrows
 * every other resolution failure, including one resolving the home itself.
 */
async function canonicalPlanningCheckout(directory: string, branch: string): Promise<boolean> {
  const home = planningHome()
  const inside = relativeInside(home, directory)
  if (inside === undefined) {
    return false
  }
  // The home resolves first, so its own failure is never reported as a missing checkout.
  const realHome = await realpath(home)
  const actual = await realpath(directory).catch((error: unknown) => {
    if (!isAbsentPathError(error)) {
      throw error
    }
    // A deleted worktree usually stays registered, so `git worktree add` alone is refused.
    throw new Error(
      `planning checkout ${directory} for ${branch} is missing; restore it (git worktree prune, then git worktree add ${directory} ${branch}) before approval`,
    )
  })
  return actual === join(realHome, inside)
}

/**
 * Check that the configured base is unchanged, the planning worktree exists at its
 * canonical path and is clean on its branch, and the user checkout is clean on the base.
 */
async function assertApprovalPreconditions(root: string, record: PlanningRecord): Promise<void> {
  const config = await loadFactoryConfig(root)
  if (config.baseBranch !== record.baseBranch) {
    throw new Error(
      "configured base branch changed since planning; re-review the batch against the intended base before approval",
    )
  }
  if (!(await canonicalPlanningCheckout(record.directory, record.branch))) {
    throw new Error(
      `planning checkout ${record.directory} is not a canonical path inside the planning home ${planningHome()}; a symlinked worktree or key directory is refused`,
    )
  }
  if (!(await checkoutAt(record.directory, { branch: record.branch }))) {
    throw new Error("planning checkout changed or is dirty")
  }
  if (!(await checkoutAt(root, { branch: record.baseBranch }))) {
    throw new Error(
      `approval requires a clean checkout of configured base branch ${record.baseBranch}`,
    )
  }
}

async function approvalPreflight(
  record: PlanningRecord,
  directory: string,
  log: (message: string) => void,
  signal?: AbortSignal,
): Promise<void> {
  await forEachSequentially(record.plans, async (brief, index) => {
    signal?.throwIfAborted()
    log(`approval proof ${index + 1}/${record.plans.length}: ${brief.slug}`)
    const plan = await loadPlan(planDirPath(directory, brief.slug))
    await proveApprovalReadiness(directory, plan, log, { requireExecutionChecks: true, signal })
  })
}

export type { ApprovalOptions, PlanningRecordBase, ReservedPlanName }
export {
  approvePlanningBranch,
  claimPlanningBranch,
  createPlanningBranch,
  initialPlanningIssues,
  listPlanningRecords,
  numberPlanBriefs,
  PLANNING_RECORD_EXTENSION,
  planningDirectory,
  planningRecordAtLocation,
  planningRecordBases,
  proveApprovalReadiness,
  readPlanningRecord,
  reservedPlanNames,
  safePlanningParents,
  sameDependencies,
  savePlanningRecord,
  selectPlanningRecord,
  validatePlanningRecord,
  validatePlanningSlug,
  withApprovalCheckout,
}

import { lstat, mkdir, readdir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises"
import { dirname, join, resolve } from "node:path"
import { parseFactoryConfig, readFactoryConfigText } from "./config.ts"
import {
  existingPlans,
  formatPlanNumber,
  makinaStateHome,
  nextPlanNumber,
  PLAN_NUMBER_WIDTH,
  repoKey,
} from "./drafts.ts"
import { errorMessage } from "./errorMessage.ts"
import { buildDirectory, executionEnvironment } from "./execution.ts"
import { executionBaselineIssues } from "./executionBaseline.ts"
import { executionIssue, planRecordPrefix } from "./executionContract.ts"
import { feasibilityIssue, runPlanPreflight } from "./feasibility.ts"
import {
  branchExists,
  currentBranch,
  git,
  gitOk,
  revParse,
  serializedWorktree,
  statusClean,
  withDisposableWorktree,
} from "./git.ts"
import { runExecutionChecks } from "./lifecycle.ts"
import { ignoreMessage } from "./noop.ts"
import { planDirectoryPattern } from "./patterns.ts"
import { gatedTaskIssue, loadPlan, validatePlan } from "./plan.ts"
import { verificationIssue } from "./planChecks.ts"
import type { PlanBrief, PlanningRecord } from "./planningTypes.ts"
import { PLAN_RECORDS_ROOT, planDirPath, planRecordDir } from "./planPaths.ts"
import { verifyPlanRecordReadiness } from "./repair.ts"
import { forEachSequentially } from "./sequential.ts"
import { readPlanStatusMarker } from "./status.ts"
import type { FactoryConfig, Plan } from "./types.ts"

const MAX_SLUG_WORDS = 3
const PUBLISHED_PLANS_PREFIX = `${PLAN_RECORDS_ROOT}/`
const slugPattern = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/u

/** Persistent planning worktrees and records; legacy external drafts are never consumed. */
export function planningDirectory(root: string): string {
  return join(makinaStateHome(), "planning", repoKey(root))
}

/** Refuse unsafe names before creating Git refs, directories, or model sessions. */
export function validatePlanningSlug(slug: string): void {
  if (!slugPattern.test(slug) || slug.split("-").length > MAX_SLUG_WORDS) {
    throw new Error("planning slug must contain one to three lowercase hyphen-separated words")
  }
}

/**
 * Check one untrusted model-supplied brief's shape, naming the offending plan, so a
 * malformed request fails with a correctable message before any branch or model spend.
 */
function planBrief(raw: unknown, index: number): PlanBrief {
  if (!raw || typeof raw !== "object" || Array.isArray(raw))
    throw new Error(`plan brief ${index + 1} must be an object with slug, objective and dependsOn`)
  const { slug, objective, dependsOn } = raw as Record<string, unknown>
  if (typeof slug !== "string" || !slugPattern.test(slug))
    throw new Error(`plan brief ${index + 1}: plan slugs must be lowercase hyphen-separated words`)
  if (typeof objective !== "string" || !objective.trim())
    throw new Error(`plan ${slug}: objective must be a nonempty scope`)
  if (!Array.isArray(dependsOn) || dependsOn.some((name) => typeof name !== "string"))
    throw new Error(`plan ${slug}: dependsOn must be an array of plan names`)
  if (new Set(dependsOn).size !== dependsOn.length)
    throw new Error(`plan ${slug}: dependsOn must not repeat a dependency`)
  return { slug, objective, dependsOn: dependsOn as string[] }
}

/** Validate a proposed multi-plan DAG, then reserve canonical numeric plan names. */
export function numberPlanBriefs(input: unknown, published: string[]): PlanBrief[] {
  if (!Array.isArray(input)) throw new Error("plans must be an array of plan briefs")
  if (input.length === 0) throw new Error("at least one plan is required")
  const briefs = input.map(planBrief)
  const names = new Set<string>()
  for (const brief of briefs) {
    if (names.has(brief.slug)) throw new Error(`plan ${brief.slug}: plan slugs must be unique`)
    names.add(brief.slug)
  }
  const resolved = new Set(published)
  const visiting = new Set<string>()
  const visit = (name: string): void => {
    if (resolved.has(name)) return
    if (visiting.has(name)) throw new Error("cyclic plan dependencies")
    const brief = briefs.find((candidate) => candidate.slug === name)
    if (!brief) throw new Error(`unknown plan dependency: ${name}`)
    visiting.add(name)
    for (const dependency of brief.dependsOn) visit(dependency)
    visiting.delete(name)
    resolved.add(name)
  }
  for (const name of names) visit(name)
  // Format every reserved number before returning, so a batch that would pass the
  // four-digit ceiling is refused before any branch, worktree or record exists.
  const first = Number(nextPlanNumber(published))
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
export async function createPlanningBranch(
  root: string,
  slug: string,
  baseBranch: string,
  briefs: unknown,
): Promise<PlanningRecord> {
  validatePlanningSlug(slug)
  const baseOid = await revParse(root, `refs/heads/${baseBranch}`)
  await validateBaseTree(root, baseOid)
  const published = await publishedPlans(root, baseOid)
  const pending = await listPlanningRecords(root)
  const plans = numberPlanBriefs(briefs, [
    ...published,
    ...pending.flatMap((batch) => batch.plans.map((plan) => plan.slug)),
  ])
  const branches = new Set(
    (await gitOk(root, ["for-each-ref", "--format=%(refname:short)", "refs/heads/plans/"]))
      .trim()
      .split("\n"),
  )
  let branch = `plans/${slug}`
  let suffix = 1
  while (branches.has(branch)) {
    suffix += 1
    branch = `plans/${slug}-${suffix}`
  }
  const directory = join(planningDirectory(root), branch.slice("plans/".length))
  await mkdir(dirname(directory), { recursive: true })
  await serializedWorktree(() => gitOk(root, ["worktree", "add", "-b", branch, directory, baseOid]))
  await safePlanningParents(directory, PLAN_RECORDS_ROOT)
  const record = { branch, root, directory, baseBranch, baseOid, plans }
  await savePlanningRecord(record)
  return record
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

/** Paths named by a NUL-delimited `git diff --name-only -z` listing. */
async function changedPaths(directory: string, args: string[]): Promise<string[]> {
  return (await gitOk(directory, ["diff", "--name-only", "-z", ...args]))
    .split("\0")
    .filter(Boolean)
}

async function validateBaseTree(root: string, oid: string): Promise<void> {
  const docs = await gitOk(root, ["ls-tree", oid, "--", "docs"])
  if (!docs) return
  if (!docs.startsWith("040000 tree ")) throw new Error("unsafe planning directory: docs")
  const plans = await gitOk(root, ["ls-tree", `${oid}:docs`, "--", "plans"])
  if (plans && !plans.startsWith("040000 tree "))
    throw new Error("unsafe planning directory: docs/plans")
}

/** Atomically publish host state outside the branch, never as a model-authored readiness marker. */
export async function savePlanningRecord(record: PlanningRecord): Promise<void> {
  const file = `${record.directory}.json`
  const temporary = `${file}.${crypto.randomUUID()}`
  await writeFile(temporary, JSON.stringify(record))
  await rename(temporary, file)
}

/** Reject symlink ancestors before giving workers write access to exact plan paths. */
export async function safePlanningParents(root: string, path: string): Promise<void> {
  let current = root
  const parents = path.split("/").map((component) => {
    current = join(current, component)
    return current
  })
  await Promise.all(
    parents.map(async (parent) => {
      const info = await lstat(parent).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error
      })
      if (info && (!info.isDirectory() || info.isSymbolicLink()))
        throw new Error(`unsafe planning directory: ${parent}`)
    }),
  )
}

/** Read only host-owned records at the expected path, cross-checking Git ownership. */
export async function listPlanningRecords(root: string): Promise<PlanningRecord[]> {
  const base = planningDirectory(root)
  const entries = await readdir(base).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error
    return []
  })
  const records = await Promise.all(
    entries
      .filter((entry) => entry.endsWith(".json"))
      .map(async (file) => {
        const record = JSON.parse(await readFile(join(base, file), "utf8")) as PlanningRecord
        if (
          record.root !== root ||
          record.directory !== join(base, file.slice(0, -".json".length)) ||
          record.branch !== `plans/${file.slice(0, -".json".length)}`
        )
          throw new Error(`invalid planning record: ${file}`)
        return (await branchExists(root, record.branch)) ? record : undefined
      }),
  )
  return records.filter((record) => record !== undefined)
}

/**
 * Select an entire batch by branch name; a unique plan name/number is also accepted.
 * With no argument, choose among batches not yet approved (retained branches stay
 * listed after approval); only when none is pending do approved batches remain
 * candidates, so a lone approved batch still reports its idempotent approval.
 * @throws {Error} Unless exactly one batch matches, naming the candidates.
 */
export function selectPlanningRecord(records: PlanningRecord[], arg: string): PlanningRecord {
  const pending = records.filter((record) => !record.approvedOid)
  const candidates = arg || pending.length === 0 ? records : pending
  const matches = arg
    ? records.filter(
        (record) =>
          record.branch === arg ||
          record.branch === `plans/${arg}` ||
          record.plans.some(
            (plan) =>
              plan.slug === arg || plan.slug.startsWith(`${arg.padStart(PLAN_NUMBER_WIDTH, "0")}-`),
          ),
      )
    : candidates
  if (matches.length !== 1)
    throw new Error(
      `select one planning branch: ${candidates.map((record) => record.branch).join(", ") || "none available"}`,
    )
  return matches[0]
}

/** Order-insensitive equality of two plan dependency lists. */
export function sameDependencies(left: readonly string[], right: readonly string[]): boolean {
  return JSON.stringify([...left].sort()) === JSON.stringify([...right].sort())
}

/** Validate every plan plus the cross-plan DAG against the agreed batch scope. */
export async function validatePlanningRecord(
  record: PlanningRecord,
  checkDiff = true,
): Promise<void> {
  const config = parseFactoryConfig(await readFactoryConfigText(record.root))
  await Promise.all(
    record.plans.map(async (brief) => {
      const { plan, issues } = await validatePlan(planDirPath(record.directory, brief.slug))
      if (!plan) throw new Error(`invalid plan ${brief.slug}: ${issues.join("; ")}`)
      // The second approval check runs on a staged squash merge before its commit;
      // approvalPreflight revalidates executable sources against that committed HEAD.
      const initialIssues = await initialPlanningIssues(
        plan,
        config,
        checkDiff ? record.directory : undefined,
      )
      if (initialIssues.length > 0) throw new Error(initialIssues.join("\n"))
      if (!sameDependencies(plan.dependsOn, brief.dependsOn))
        throw new Error(`plan dependencies changed: ${brief.slug}`)
    }),
  )
  if (!checkDiff) return
  const paths = await changedPaths(record.directory, [record.baseOid, "HEAD"])
  if (!confinedToBatchPlans(record, paths))
    throw new Error("planning branch changed files outside its assigned plans")
}

/**
 * Authoring cannot fabricate execution progress or pre-complete future
 * implementation. When the checkout is supplied, also reject execution-witness
 * sources and fixtures that do not exist at the baseline they claim to prove,
 * returning every static issue in one pass instead of one per authoring round.
 */
export async function initialPlanningIssues(
  plan: Plan,
  config?: FactoryConfig,
  root?: string,
): Promise<string[]> {
  const issues: string[] = []
  if (plan.status !== "todo" || plan.tasks.some((task) => task.status !== "todo" || task.mergedAs))
    issues.push(`new plan ${plan.slug} must have todo tasks and no landing evidence`)
  if ((await readPlanStatusMarker(plan.dir)) !== "todo")
    issues.push(`new plan ${plan.slug} STATUS.md must declare status: todo`)
  if (!plan.checks?.length)
    issues.push(`new plan ${plan.slug} PLAN.md must declare integration checks in frontmatter`)
  const gated = gatedTaskIssue(plan)
  if (gated) issues.push(gated)
  const missing = plan.tasks.find((task) => !task.checks?.length)
  if (missing)
    issues.push(
      `task '${missing.id}' must declare approved lightweight checks in frontmatter; shell access is unavailable to developers/reviewers`,
    )
  const feasibility = feasibilityIssue(plan)
  if (feasibility) issues.push(feasibility)
  // With a checkout, judge fixture ownership where the record actually lives.
  const execution = executionIssue(plan, root ? await planRecordPrefix(root, plan) : undefined)
  if (execution) issues.push(execution)
  if (root) issues.push(...(await executionBaselineIssues(root, plan)))
  const verification = config ? verificationIssue(plan, config) : undefined
  if (verification) issues.push(verification)
  return [...new Set(issues)]
}

/** Progress and cancellation for a long approval proof run. */
export interface ApprovalOptions {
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
export async function approvePlanningBranch(
  root: string,
  arg: string,
  options: ApprovalOptions = {},
): Promise<string> {
  const { log = ignoreMessage, signal } = options
  signal?.throwIfAborted()
  const record = selectPlanningRecord(await listPlanningRecords(root), arg)
  if (!record.readyOid || record.readyOid !== (await revParse(root, `refs/heads/${record.branch}`)))
    throw new Error("planning branch is not independently reviewed at its current commit")
  const readyOid = record.readyOid
  if (record.approvedOid) {
    const reachable = await git(root, [
      "merge-base",
      "--is-ancestor",
      record.approvedOid,
      `refs/heads/${record.baseBranch}`,
    ])
    if (reachable.code !== 0)
      throw new Error("previous approval is no longer reachable from the configured base branch")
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
  await validatePlanningRecord(record)
  const base = await revParse(root, "HEAD")
  // The squash diffs against merge-base(base, readyOid); on a base rewritten below the
  // reviewed baseline that would re-apply dropped non-plan commits, so refuse it here.
  if ((await git(root, ["merge-base", "--is-ancestor", record.baseOid, base])).code !== 0)
    throw new Error(
      "configured base branch no longer contains the planning baseline; re-review the batch against the current base",
    )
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
  const { root, record, readyOid, base, directory, log, signal } = landing
  const merged = await git(directory, ["merge", "--squash", readyOid])
  if (merged.code !== 0)
    throw new Error(
      `approval conflicts with ${record.baseBranch}: ${merged.stderr || merged.stdout}`,
    )
  // The approval commit may carry only the reviewed plan files, whatever the merge base.
  const staged = await changedPaths(directory, ["--cached", base])
  if (staged.length === 0)
    throw new Error(
      `approval squash stages no plan changes on ${record.baseBranch}; nothing landed`,
    )
  if (!confinedToBatchPlans(record, staged))
    throw new Error(
      `approval squash would change files outside the batch's plans on ${record.baseBranch}; nothing landed`,
    )
  await validatePlanningRecord({ ...record, directory }, false)
  // Duplicate numeric identities across independently authored batches fail closed.
  const allPlans = await existingPlans(directory)
  const numbers = allPlans.map((name) => name.slice(0, PLAN_NUMBER_WIDTH))
  if (new Set(numbers).size !== numbers.length)
    throw new Error("plan numbers collide with the base branch; renumber and re-review the batch")
  requirePublishedDependencies(record, allPlans)
  await gitOk(directory, ["commit", "-m", approvalSubject(record)])
  await approvalPreflight(record, directory, log, signal)
  signal?.throwIfAborted()
  const oid = await revParse(directory, "HEAD")
  if (
    (await currentBranch(root)) !== record.baseBranch ||
    (await revParse(root, "HEAD")) !== base ||
    !(await statusClean(root))
  )
    throw new Error("base checkout changed during approval; nothing landed")
  await gitOk(root, ["merge", "--ff-only", oid])
  if ((await revParse(root, `refs/heads/${record.baseBranch}`)) !== oid)
    throw new Error(
      `approval landing could not be verified on ${record.baseBranch}; expected ${oid}`,
    )
  record.approvedOid = oid
  await savePlanningRecord(record)
  return `Approved ${record.branch}: squash-merged ${record.plans.length} plan(s) into ${record.baseBranch} as ${oid}; planning branch retained; implementation not started.`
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
    if (missing)
      throw new Error(
        `plan ${plan.slug} depends on ${missing}, which is not on ${record.baseBranch}; approve the planning branch that owns it first`,
      )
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
  const log = await git(root, [
    "log",
    "--first-parent",
    "--format=%H %P%x00%s",
    `refs/heads/${record.baseBranch}`,
    `^${record.baseOid}`,
  ])
  if (log.code !== 0) return undefined
  const subject = approvalSubject(record)
  const candidates = log.stdout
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
  const paths = await changedPaths(root, [parent, oid])
  if (paths.length === 0 || !confinedToBatchPlans(record, paths)) return false
  const trees = await Promise.all(
    record.plans.map(async (plan) => {
      const path = planRecordDir(plan.slug)
      const [landed, reviewed, previous] = await Promise.all([
        git(root, ["rev-parse", "--verify", "--quiet", `${oid}:${path}`]),
        git(root, ["rev-parse", "--verify", "--quiet", `${readyOid}:${path}`]),
        git(root, ["rev-parse", "--verify", "--quiet", `${parent}:${path}`]),
      ])
      return (
        landed.code === 0 &&
        reviewed.code === 0 &&
        previous.code !== 0 &&
        landed.stdout.trim() === reviewed.stdout.trim()
      )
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
export async function withApprovalCheckout<T>(
  root: string,
  ref: string,
  log: (message: string) => void,
  work: (directory: string) => Promise<T>,
): Promise<T> {
  const environment = await executionEnvironment(root)
  const scratch = environment.variables.TMPDIR
  if (!scratch) {
    await environment.dispose()
    throw new Error("approval scratch directory is unavailable")
  }
  const directory = join(scratch, "approval")
  const onCleanupFailure = (step: string, error: unknown): void =>
    log(`approval checkout cleanup could not ${step}: ${errorMessage(error)}`)
  try {
    return await withDisposableWorktree(root, { ref, directory, onCleanupFailure }, work)
  } finally {
    await cleanupSteps(onCleanupFailure, [
      ["delete scratch", () => environment.dispose()],
      // The path is unique, so its build output can never be reused.
      [
        "delete build output",
        () => rm(buildDirectory(directory), { recursive: true, force: true }),
      ],
    ])
  }
}

/**
 * Run cleanup steps in order, each after the previous one finished; a failed
 * step is reported to `onCleanupFailure` and never thrown, so cleanup cannot mask the work's outcome.
 */
async function cleanupSteps(
  onCleanupFailure: (step: string, error: unknown) => void,
  steps: Array<[string, () => Promise<unknown>]>,
): Promise<void> {
  await forEachSequentially(steps, async ([name, step]) => {
    await step().catch((error: unknown) => {
      onCleanupFailure(name, error)
    })
  })
}

/**
 * Prove a committed plan in an approval checkout: committed records, preflight, and
 * (when required or declared) fresh-checkout execution witnesses. Legacy drafts
 * without execution checks remain publishable, so the planning path requires them
 * explicitly.
 */
export async function proveApprovalReadiness(
  directory: string,
  plan: Plan,
  log: (message: string) => void,
  options: { requireExecutionChecks: boolean; signal?: AbortSignal },
): Promise<void> {
  const { requireExecutionChecks, signal } = options
  await verifyPlanRecordReadiness(directory, plan)
  await runPlanPreflight(plan, directory, log, signal)
  if (requireExecutionChecks || plan.executionChecks)
    await runExecutionChecks(directory, plan, log, { signal })
}

/**
 * Check that the configured base is unchanged, the planning worktree is clean on
 * its branch, and the user checkout is clean on the base.
 */
async function assertApprovalPreconditions(root: string, record: PlanningRecord): Promise<void> {
  const config = parseFactoryConfig(await readFactoryConfigText(root))
  if (config.baseBranch !== record.baseBranch)
    throw new Error(
      "configured base branch changed since planning; re-review the batch against the intended base before approval",
    )
  if (
    (await realpath(record.directory)) !== resolve(record.directory) ||
    (await currentBranch(record.directory)) !== record.branch ||
    !(await statusClean(record.directory))
  )
    throw new Error("planning checkout changed or is dirty")
  if ((await currentBranch(root)) !== record.baseBranch || !(await statusClean(root)))
    throw new Error(
      `approval requires a clean checkout of configured base branch ${record.baseBranch}`,
    )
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

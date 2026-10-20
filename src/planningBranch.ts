import { lstat, mkdir, readdir, readFile, realpath, rename, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { dirname, join, resolve } from "node:path"
import process from "node:process"
import { existingPlans, nextPlanNumber } from "./author.ts"
import { parseFactoryConfig, readFactoryConfigText } from "./config.ts"
import { formatPlanNumber, PLAN_NUMBER_WIDTH, repoKey } from "./drafts.ts"
import { executionBaselineIssues } from "./executionBaseline.ts"
import { executionIssue } from "./executionContract.ts"
import { feasibilityIssue, runPlanPreflight } from "./feasibility.ts"
import { branchExists, currentBranch, git, gitOk, revParse, statusClean } from "./git.ts"
import { runExecutionChecks } from "./lifecycle.ts"
import { planDirectoryPattern } from "./patterns.ts"
import { gatedTaskIssue, loadPlan, validatePlan } from "./plan.ts"
import { verificationIssue } from "./planChecks.ts"
import type { PlanBrief, PlanningRecord } from "./planningTypes.ts"
import { verifyPlanRecordReadiness } from "./repair.ts"
import { readPlanStatusMarker } from "./status.ts"
import type { FactoryConfig, Plan } from "./types.ts"

const MAX_SLUG_WORDS = 3
const slugPattern = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/u

/** Persistent planning worktrees and records; legacy external drafts are never consumed. */
export function planningDirectory(root: string): string {
  return join(
    process.env.XDG_STATE_HOME || join(homedir(), ".local", "state"),
    "makina",
    "planning",
    repoKey(root),
  )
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
  const published = (
    await gitOk(root, ["ls-tree", "--name-only", `${baseOid}:docs/plans`]).catch(() => "")
  )
    .trim()
    .split("\n")
    .filter((name) => planDirectoryPattern.test(name))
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
  await gitOk(root, ["worktree", "add", "-b", branch, directory, baseOid])
  await safePlanningParents(directory, "docs/plans")
  const record = { branch, root, directory, baseBranch, baseOid, plans }
  await savePlanningRecord(record)
  return record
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

/** Select an entire batch by branch name; a unique plan name/number is also accepted. */
export function selectPlanningRecord(records: PlanningRecord[], arg: string): PlanningRecord {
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
    : records
  if (matches.length !== 1)
    throw new Error(
      `select one planning branch: ${records.map((record) => record.branch).join(", ") || "none available"}`,
    )
  return matches[0]
}

/** Validate every plan plus the cross-plan DAG against the agreed batch scope. */
export async function validatePlanningRecord(
  record: PlanningRecord,
  checkDiff = true,
): Promise<void> {
  const config = parseFactoryConfig(await readFactoryConfigText(record.root))
  await Promise.all(
    record.plans.map(async (brief) => {
      const { plan, issues } = await validatePlan(
        join(record.directory, "docs", "plans", brief.slug),
      )
      if (!plan) throw new Error(`invalid plan ${brief.slug}: ${issues.join("; ")}`)
      // The second approval check runs on a staged squash merge before its commit;
      // approvalPreflight revalidates executable sources against that committed HEAD.
      const initialIssues = await initialPlanningIssues(
        plan,
        config,
        checkDiff ? record.directory : undefined,
      )
      if (initialIssues.length > 0) throw new Error(initialIssues.join("\n"))
      if (
        JSON.stringify([...plan.dependsOn].sort()) !== JSON.stringify([...brief.dependsOn].sort())
      )
        throw new Error(`plan dependencies changed: ${brief.slug}`)
    }),
  )
  if (!checkDiff) return
  const paths = (
    await gitOk(record.directory, ["diff", "--name-only", "-z", record.baseOid, "HEAD"])
  )
    .split("\0")
    .filter(Boolean)
  if (
    paths.some((path) => !record.plans.some((plan) => path.startsWith(`docs/plans/${plan.slug}/`)))
  )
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
  const execution = executionIssue(plan)
  if (execution) issues.push(execution)
  if (root) issues.push(...(await executionBaselineIssues(root, plan)))
  const verification = config ? verificationIssue(plan, config) : undefined
  if (verification) issues.push(verification)
  return [...new Set(issues)]
}

/** Squash a reviewed batch on the configured base, preserving its branch and all worker commits. */
export async function approvePlanningBranch(root: string, arg: string): Promise<string> {
  const record = selectPlanningRecord(await listPlanningRecords(root), arg)
  if (!record.readyOid || record.readyOid !== (await revParse(root, `refs/heads/${record.branch}`)))
    throw new Error("planning branch is not independently reviewed at its current commit")
  if (record.approvedOid) {
    const reachable = await git(root, [
      "merge-base",
      "--is-ancestor",
      record.approvedOid,
      `refs/heads/${record.baseBranch}`,
    ])
    if (reachable.code !== 0)
      throw new Error("previous approval is no longer reachable from the configured base branch")
    return `Already approved ${record.branch} as ${record.approvedOid}; planning branch retained; implementation not started.`
  }
  await approvalCheckout(root, record)
  await validatePlanningRecord(record)
  const base = await revParse(root, "HEAD")
  const directory = `${record.directory}-approve-${crypto.randomUUID()}`
  await gitOk(root, ["worktree", "add", "--detach", directory, base])
  try {
    const merged = await git(directory, ["merge", "--squash", record.readyOid])
    if (merged.code !== 0)
      throw new Error(
        `approval conflicts with ${record.baseBranch}: ${merged.stderr || merged.stdout}`,
      )
    await validatePlanningRecord({ ...record, directory }, false)
    // Duplicate numeric identities across independently authored batches fail closed.
    const allPlans = await existingPlans(directory)
    const numbers = allPlans.map((name) => name.slice(0, PLAN_NUMBER_WIDTH))
    if (new Set(numbers).size !== numbers.length)
      throw new Error("plan numbers collide with the base branch; renumber and re-review the batch")
    await gitOk(directory, ["commit", "-m", `docs(plans): approve ${record.branch}`])
    await approvalPreflight(record, directory)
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
  } finally {
    await gitOk(root, ["worktree", "remove", "--force", directory])
  }
}

async function approvalCheckout(root: string, record: PlanningRecord): Promise<void> {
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

async function approvalPreflight(record: PlanningRecord, directory: string): Promise<void> {
  await record.plans.reduce(async (previous, brief) => {
    await previous
    const plan = await loadPlan(join(directory, "docs/plans", brief.slug))
    await verifyPlanRecordReadiness(directory, plan)
    await runPlanPreflight(plan, directory, () => undefined)
    await runExecutionChecks(directory, plan, () => undefined)
  }, Promise.resolve())
}

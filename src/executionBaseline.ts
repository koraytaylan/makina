import { lstat } from "node:fs/promises"
import { join } from "node:path"
import { INTEGRATION_EXECUTION } from "./executionContract.ts"
import { git } from "./git.ts"
import type { ExecutionCheck, Plan } from "./types.ts"

const REGULAR_FILE_MODES = new Set(["100644", "100755"])
const OUTPUT_SEPARATOR = /\s+/u

/** Options for the cheap pre-execution source and fixture audit. */
export interface ExecutionBaselineOptions {
  baselineRef?: string
  integrationBaselineRef?: string
  signal?: AbortSignal
  /** Authoring validation may accept plan-owned files before their checkpoint commit. */
  allowPlanWorkingTree?: boolean
}

interface BaselineContext {
  root: string
  plan: Plan
  pending: Set<string>
  baselineRef: string
  integrationRef: string
  options: ExecutionBaselineOptions
}

/**
 * Reject execution witnesses whose constraint or fixture sources are absent
 * from the baseline they claim to prove. Sources are proof inputs, not future
 * task outputs: a prerequisite-owned file created by this plan is listed under
 * `touches` and cannot be cited until a later baseline already contains it.
 */
export async function executionBaselineIssues(
  root: string,
  plan: Plan,
  options: ExecutionBaselineOptions = {},
): Promise<string[]> {
  const baselineRef = options.baselineRef ?? "HEAD"
  const context: BaselineContext = {
    root,
    plan,
    pending: new Set(
      plan.tasks.filter((task) => !task.gated && task.status !== "done").map((task) => task.id),
    ),
    baselineRef,
    integrationRef: options.integrationBaselineRef ?? baselineRef,
    options,
  }
  const issues = await Promise.all(
    (plan.executionChecks ?? []).map((check) => checkBaselineIssues(check, context)),
  )
  return [...new Set(issues.flat())]
}

async function checkBaselineIssues(
  check: ExecutionCheck,
  context: BaselineContext,
): Promise<string[]> {
  context.options.signal?.throwIfAborted()
  const integration = check.tasks.includes(INTEGRATION_EXECUTION)
  if (!(integration || check.tasks.some((id) => context.pending.has(id)))) return []
  const constraints = (check.constraints ?? []).filter(
    (constraint) => integration || context.pending.has(constraint.task),
  )
  const ref = integration ? context.integrationRef : context.baselineRef
  const [sources, fixtures] = await Promise.all([
    sourceIssuesFor(check, constraints, ref, context),
    fixtureIssuesFor(check, ref, context),
  ])
  return [...sources, ...fixtures]
}

async function sourceIssuesFor(
  check: ExecutionCheck,
  constraints: NonNullable<ExecutionCheck["constraints"]>,
  ref: string,
  context: BaselineContext,
): Promise<string[]> {
  const issues = await Promise.all(
    constraints.flatMap((constraint) =>
      constraint.sources.map(async (source) => {
        const issue = await baselinePathIssue(ref, source, context)
        return issue
          ? `execution check '${check.name}' constraint '${constraint.task}' source '${source}' ${issue}`
          : undefined
      }),
    ),
  )
  return issues.filter((issue): issue is string => issue !== undefined)
}

async function fixtureIssuesFor(
  check: ExecutionCheck,
  ref: string,
  context: BaselineContext,
): Promise<string[]> {
  const issues = await Promise.all(
    (check.fixtures ?? []).map(async (fixture) => {
      const issue = await baselinePathIssue(ref, fixture.source, context)
      return issue
        ? `execution check '${check.name}' fixture source '${fixture.source}' ${issue}`
        : undefined
    }),
  )
  return issues.filter((issue): issue is string => issue !== undefined)
}

async function baselinePathIssue(
  ref: string,
  path: string,
  context: BaselineContext,
): Promise<string | undefined> {
  const tree = await git(context.root, ["ls-tree", ref, "--", path])
  if (tree.code !== 0) return `cannot be inspected at baseline '${ref}'`
  const mode = tree.stdout.trim().split(OUTPUT_SEPARATOR)[0]
  if (!mode) {
    // Authoring validation may see plan-owned files before their checkpoint commit;
    // execution readiness in a fresh checkout never relies on an uncommitted tree.
    if (
      context.options.allowPlanWorkingTree &&
      path.startsWith(`docs/plans/${context.plan.slug}/`)
    ) {
      const info = await lstat(join(context.root, path)).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error
      })
      if (info?.isFile()) return undefined
    }
    return `is absent at baseline '${ref}'; cite only files already tracked there and list future files under the task's touches`
  }
  if (!REGULAR_FILE_MODES.has(mode)) return `is not a tracked regular file at baseline '${ref}'`
  return undefined
}

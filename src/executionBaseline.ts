import { lstat } from "node:fs/promises"
import { join } from "node:path"
import {
  applicableConstraints,
  INTEGRATION_EXECUTION,
  planRecordPrefix,
} from "./executionContract.ts"
import { isAbsentPathError } from "./fsPath.ts"
import { git } from "./git.ts"
import { pendingTasks } from "./planChecks.ts"
import type { ExecutionCheck, Plan } from "./types.ts"

const REGULAR_FILE_MODES = new Set(["100644", "100755"])
const OUTPUT_SEPARATOR = /\s+/u
/** Bounded Git fan-out: plans may cite dozens of sources on constrained hosts. */
const INSPECTION_CONCURRENCY = 8

/** Options for the cheap pre-execution source and fixture audit. */
export interface ExecutionBaselineOptions {
  baselineRef?: string
  integrationBaselineRef?: string
  signal?: AbortSignal
  /** Authoring validation may accept plan-owned files before their checkpoint commit. */
  allowPlanWorkingTree?: boolean
}

/** One cited path and the message prefix naming where the plan cites it. */
interface BaselineSubject {
  ref: string
  path: string
  label: string
}

const inspectionKey = (ref: string, path: string) => `${ref}\0${path}`

/**
 * Reject execution witnesses whose constraint or fixture sources are absent
 * from the baseline they claim to prove. Sources are proof inputs, not future
 * task outputs: a prerequisite-owned file created by this plan is listed under
 * `touches` and cannot be cited until a later baseline already contains it.
 * Each distinct path is inspected once, with bounded concurrency, and an
 * uninspectable baseline is reported once rather than per path.
 */
export async function executionBaselineIssues(
  root: string,
  plan: Plan,
  options: ExecutionBaselineOptions = {},
): Promise<string[]> {
  options.signal?.throwIfAborted()
  const baselineRef = options.baselineRef ?? "HEAD"
  const integrationRef = options.integrationBaselineRef ?? baselineRef
  const pending = new Set(pendingTasks(plan).map((task) => task.id))
  const subjects = (plan.executionChecks ?? []).flatMap((check) =>
    checkSubjects(check, pending, baselineRef, integrationRef),
  )
  const refs = [...new Set(subjects.map((subject) => subject.ref))]
  const refIssues = await boundedMap(refs, options.signal, async (ref) =>
    (await git(root, ["rev-parse", "--verify", "--quiet", `${ref}^{tree}`])).code === 0
      ? undefined
      : `execution baseline '${ref}' cannot be inspected; no cited source or fixture can be verified`,
  )
  const invalid = new Set(refs.filter((_, index) => refIssues[index] !== undefined))
  const recordPrefix = options.allowPlanWorkingTree ? await planRecordPrefix(root, plan) : undefined
  const unique = new Map<string, BaselineSubject>()
  for (const subject of subjects) {
    if (!invalid.has(subject.ref)) unique.set(inspectionKey(subject.ref, subject.path), subject)
  }
  const inspected = [...unique.values()]
  const outcomes = await boundedMap(inspected, options.signal, (subject) =>
    baselinePathIssue(root, subject, recordPrefix),
  )
  const outcome = new Map(
    inspected.map((subject, index) => [inspectionKey(subject.ref, subject.path), outcomes[index]]),
  )
  const issues = subjects.flatMap((subject) => {
    const issue = outcome.get(inspectionKey(subject.ref, subject.path))
    return issue ? [`${subject.label} ${issue}`] : []
  })
  return [
    ...new Set([...refIssues.filter((issue): issue is string => issue !== undefined), ...issues]),
  ]
}

/** Cited paths of a check that still has pending work, sources before fixtures. */
function checkSubjects(
  check: ExecutionCheck,
  pending: ReadonlySet<string>,
  baselineRef: string,
  integrationRef: string,
): BaselineSubject[] {
  const integration = check.tasks.includes(INTEGRATION_EXECUTION)
  if (!(integration || check.tasks.some((id) => pending.has(id)))) return []
  const ref = integration ? integrationRef : baselineRef
  const sources = applicableConstraints(check, pending).flatMap((constraint) =>
    constraint.sources.map((path) => ({
      ref,
      path,
      label: `execution check '${check.name}' constraint '${constraint.task}/${constraint.name}' source '${path}'`,
    })),
  )
  const fixtures = (check.fixtures ?? []).map((fixture) => ({
    ref,
    path: fixture.source,
    label: `execution check '${check.name}' fixture source '${fixture.source}'`,
  }))
  return [...sources, ...fixtures]
}

/**
 * Map in input order with at most {@link INSPECTION_CONCURRENCY} calls in
 * flight. Once any call rejects, no further item starts; the rejection is
 * deferred until the calls already in flight (at most one fewer than the
 * bound) settle, so no Git work outlives the returned promise. The first
 * rejection in worker order is rethrown.
 */
export async function boundedMap<T, R>(
  items: readonly T[],
  signal: AbortSignal | undefined,
  work: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length)
  let next = 0
  let failed = false
  const worker = async (): Promise<void> => {
    if (failed) return
    const index = next
    if (index >= items.length) return
    next += 1
    try {
      signal?.throwIfAborted()
      results[index] = await work(items[index] as T)
    } catch (error) {
      failed = true
      throw error
    }
    return worker()
  }
  const settled = await Promise.allSettled(
    Array.from({ length: Math.min(INSPECTION_CONCURRENCY, items.length) }, () => worker()),
  )
  const rejected = settled.find((outcome) => outcome.status === "rejected")
  if (rejected) throw rejected.reason
  return results
}

async function baselinePathIssue(
  root: string,
  { ref, path }: BaselineSubject,
  recordPrefix: string | undefined,
): Promise<string | undefined> {
  const tree = await git(root, ["ls-tree", ref, "--", path])
  if (tree.code !== 0) return `cannot be inspected at baseline '${ref}'`
  const mode = tree.stdout.trim().split(OUTPUT_SEPARATOR)[0]
  if (!mode) {
    // Authoring validation may see plan-owned files before their checkpoint commit;
    // execution readiness in a fresh checkout never relies on an uncommitted tree.
    if (recordPrefix !== undefined && path.startsWith(recordPrefix)) {
      // ENOTDIR (a cited path under a record file) proves absence like ENOENT; other errors fail closed.
      const draft = await lstat(join(root, path)).then(
        (info) => info.isFile(),
        (error: unknown) => {
          if (isAbsentPathError(error)) return false
          throw error
        },
      )
      if (draft) return undefined
    }
    return `is absent at baseline '${ref}'; cite only files already tracked there and list future files under the task's touches`
  }
  if (!REGULAR_FILE_MODES.has(mode)) return `is not a tracked regular file at baseline '${ref}'`
  return undefined
}

import { join } from "node:path"
import { applicableConstraints, planRecordPrefix } from "./executionContract.ts"
import { INTEGRATION_EXECUTION } from "./executionFields.ts"
import { lstatIfPresent } from "./fsPath.ts"
import { git } from "./git.ts"
import { resolveRevision } from "./gitRepository.ts"
import { REGULAR_FILE_MODES } from "./gitTree.ts"
import { pendingTasks } from "./planChecks.ts"
import { mapBounded } from "./sequential.ts"
import type { ExecutionCheck, Plan } from "./types.ts"

const OUTPUT_SEPARATOR = /\s+/u
/** Bounded Git fan-out: plans may cite dozens of sources on constrained hosts. */
const INSPECTION_CONCURRENCY = 8

/** Options for the cheap pre-execution source and fixture audit. */
interface ExecutionBaselineOptions {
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
async function executionBaselineIssues(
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
  const refIssues = await mapBounded(
    refs,
    INSPECTION_CONCURRENCY,
    async (ref): Promise<string | undefined> => {
      if ((await resolveRevision(root, `${ref}^{tree}`)) === undefined) {
        return `execution baseline '${ref}' cannot be inspected; no cited source or fixture can be verified`
      }
    },
    { parent: options.signal },
  )
  const invalid = new Set(refs.filter((_, index) => refIssues[index] !== undefined))
  let recordPrefix: string | undefined
  if (options.allowPlanWorkingTree) {
    recordPrefix = await planRecordPrefix(root, plan)
  } else {
    recordPrefix = undefined
  }
  const unique = new Map<string, BaselineSubject>()
  for (const subject of subjects) {
    if (!invalid.has(subject.ref)) {
      unique.set(inspectionKey(subject.ref, subject.path), subject)
    }
  }
  const inspected = [...unique.values()]
  const outcomes = await mapBounded(
    inspected,
    INSPECTION_CONCURRENCY,
    (subject) => baselinePathIssue(root, subject, recordPrefix),
    { parent: options.signal },
  )
  const outcome = new Map(
    inspected.map((subject, index) => [inspectionKey(subject.ref, subject.path), outcomes[index]]),
  )
  const issues = subjects.flatMap((subject) => {
    const issue = outcome.get(inspectionKey(subject.ref, subject.path))
    if (issue) {
      return [`${subject.label} ${issue}`]
    }
    return []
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
  if (!(integration || check.tasks.some((id) => pending.has(id)))) {
    return []
  }
  let ref: string
  if (integration) {
    ref = integrationRef
  } else {
    ref = baselineRef
  }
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

async function baselinePathIssue(
  root: string,
  { ref, path }: BaselineSubject,
  recordPrefix: string | undefined,
): Promise<string | undefined> {
  const tree = await git(root, ["ls-tree", ref, "--", path])
  if (tree.code !== 0) {
    return `cannot be inspected at baseline '${ref}'`
  }
  const [mode] = tree.stdout.trim().split(OUTPUT_SEPARATOR)
  if (!mode) {
    // Authoring validation may see plan-owned files before their checkpoint commit;
    // execution readiness in a fresh checkout never relies on an uncommitted tree.
    // ENOTDIR (a cited path under a record file) proves absence like ENOENT; other errors fail closed.
    if (
      recordPrefix !== undefined &&
      path.startsWith(recordPrefix) &&
      (await lstatIfPresent(join(root, path)))?.isFile() === true
    ) {
      return undefined
    }
    return `is absent at baseline '${ref}'; cite only files already tracked there and list future files under the task's touches`
  }
  if (!REGULAR_FILE_MODES.has(mode)) {
    return `is not a tracked regular file at baseline '${ref}'`
  }
  return undefined
}

export type { ExecutionBaselineOptions }
export { executionBaselineIssues }

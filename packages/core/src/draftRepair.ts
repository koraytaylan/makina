/**
 * Repair scope for unapproved planning batches: a request names a batch with
 * `planning:<branch-slug>/<NNNN-slug>`, the repair runs in that batch's planning
 * checkout, and an independent ACCEPT marks the repaired commit as reviewed so
 * `/makina-approve` can land it. The proofs are approval's own proofs.
 */
import { PLANNING_BRANCH_PREFIX } from "./checkpoint.ts"
import { asRefusal } from "./errorMessage.ts"
import type { GateRunOptions } from "./gateResult.ts"
import { gitOk } from "./git.ts"
import { revParse } from "./gitRepository.ts"
import { statusClean, uncommittedPaths } from "./gitStatus.ts"
import { commitAll } from "./gitTree.ts"
import { planDirectoryPattern } from "./patterns.ts"
import { loadPlan } from "./plan.ts"
import { proveApprovalReadiness } from "./planningApprovalChecks.ts"
import { listPlanningRecords, savePlanningRecord } from "./planningRecords.ts"
import type { PlanningRecord } from "./planningTypes.ts"
import { validatePlanningRecord } from "./planningValidation.ts"
import { planDirPath, planRecordDir } from "./planPaths.ts"
import { forEachSequentially } from "./sequential.ts"

/** `planning:<branch-slug>/<plan-reference>`; the plan reference stops at the first delimiter. */
const DRAFT_REFERENCE_PATTERN =
  /(?:^|[\s,;(])planning:(?<branch>[A-Za-z0-9][A-Za-z0-9._-]*)\/(?<plan>[^\s,;()[\]{}<>"'`]+)/gu

const MALFORMED_DRAFT = /\bplanning:/iu
const MIXED_SCOPE = /\d|(?:^|,)\s*all\s*(?:,|$)/iu

/** Longest list of out-of-batch paths a refusal names. */
const MAX_REPORTED_PATHS = 8

/** The planning batch a repair targets and every plan that batch must make approvable. */
interface DraftRepairScope {
  record: PlanningRecord
  targets: string[]
}

/** The `planning:<branch-slug>/<NNNN-slug>` reference that names `record` to a repair. */
export function draftRepairReference(record: PlanningRecord): string {
  return `planning:${record.branch.slice(PLANNING_BRANCH_PREFIX.length)}/${record.plans[0]?.slug}`
}

/**
 * The planning batch a free-text repair request names, or undefined when it names
 * none. Every reference must name one batch that is still unapproved and contains
 * the named plan; a bare plan number never names a draft.
 * @throws {Error} A refusal when a reference is malformed, names no batch, names a
 *   plan outside its batch, names several batches, or names an already approved batch.
 */
export async function draftRepairScope(
  root: string,
  instructions: string,
): Promise<DraftRepairScope | undefined> {
  const references = [...instructions.matchAll(DRAFT_REFERENCE_PATTERN)].map(
    ([, branch, plan]) => ({
      branch,
      plan: plan.replace(TRAILING_REFERENCE_PUNCTUATION, ""),
    }),
  )
  const remainder = instructions.replace(DRAFT_REFERENCE_PATTERN, " ")
  if (MALFORMED_DRAFT.test(remainder)) {
    throw new Error(
      asRefusal("repair scope needs a planning reference as planning:<branch>/<NNNN-slug>"),
    )
  }
  if (references.length === 0) {
    return undefined
  }
  if (MIXED_SCOPE.test(remainder)) {
    throw new Error(
      asRefusal(
        "repair names both a planning batch and published plans; name one scope per repair and put instructions after --",
      ),
    )
  }
  const records = await listPlanningRecords(root)
  const scopes = references.map(({ branch, plan }): DraftRepairScope => {
    const reference = `planning:${branch}/${plan}`
    if (!planDirectoryPattern.test(plan)) {
      throw new Error(asRefusal(`${reference} does not name a plan as NNNN-slug`))
    }
    const batches = records.filter(
      (candidate) => candidate.branch === `${PLANNING_BRANCH_PREFIX}${branch}`,
    )
    if (batches.length !== 1) {
      throw new Error(
        asRefusal(
          `${reference} names no single planning batch on ${PLANNING_BRANCH_PREFIX}${branch}`,
        ),
      )
    }
    const [record] = batches
    if (!record.plans.some((brief) => brief.slug === plan)) {
      throw new Error(asRefusal(`${reference}: ${plan} is not a plan of ${record.branch}`))
    }
    if (record.approvedOid) {
      throw new Error(
        asRefusal(`${record.branch} is already approved; repair its published plans instead`),
      )
    }
    return { record, targets: record.plans.map((brief) => brief.slug) }
  })
  const [first, ...rest] = scopes
  if (rest.some((scope) => scope.record.branch !== first.record.branch)) {
    throw new Error(asRefusal("repair names several planning batches; name one batch per repair"))
  }
  return first
}

/**
 * Approval's own readiness proofs for every plan of the batch, run against its
 * planning checkout at the host's current evidence: the batch validation, then per
 * plan the record, preflight and execution-witness proofs approval requires.
 * @returns The proof log lines, in order.
 * @throws {Error} When the batch or any of its plans is not approvable.
 */
export async function verifyDraftRepair(
  record: PlanningRecord,
  root: string,
  signal?: AbortSignal,
  onProgress?: GateRunOptions["onProgress"],
): Promise<string[]> {
  const evidence: string[] = []
  const log = (message: string): void => {
    evidence.push(message)
  }
  await validatePlanningRecord({ ...record, root })
  await forEachSequentially(record.plans, async (brief) => {
    const plan = await loadPlan(planDirPath(record.directory, brief.slug))
    await proveApprovalReadiness(record.directory, plan, log, {
      requireExecutionChecks: true,
      signal,
      onProgress,
    })
  })
  return evidence
}

/**
 * Commit the repaired batch's changes as the host, from the working tree a repair left. A repair
 * role's sandbox cannot write the shared Git directory, so the host commits; a change outside the
 * batch's own plan directories is refused, and nothing is committed then.
 * @throws {Error} When a changed path lies outside the batch's plan directories.
 */
export async function commitDraftRepair(record: PlanningRecord): Promise<void> {
  const changed = await uncommittedPaths(record.directory)
  if (changed.length === 0) {
    return
  }
  const planDirs = record.plans.map((brief) => `${planRecordDir(brief.slug)}/`)
  const outside = changed.filter((path) => !planDirs.some((dir) => path.startsWith(dir)))
  if (outside.length > 0) {
    throw new Error(
      `repair changed files outside the planning batch's plans: ${outside.slice(0, MAX_REPORTED_PATHS).join(", ")}`,
    )
  }
  // A repair sandbox can leave index entries whose blobs were never written, which reading them
  // (reset, or add of an unchanged path) cannot survive. The batch's entries are dropped from the
  // index without reading any blob, and commitAll then stages each path from the working tree.
  const pathspecs = planDirs.map((dir) => dir.slice(0, -1))
  const indexed = (await gitOk(record.directory, ["ls-files", "-z", "--", ...pathspecs]))
    .split("\0")
    .filter(Boolean)
  if (indexed.length > 0) {
    await gitOk(record.directory, ["update-index", "--force-remove", "-z", "--stdin"], {
      input: indexed.join("\0"),
    })
  }
  await commitAll(record.directory, `docs(plans): repair planning batch ${record.branch}`)
}

/**
 * Record the repaired planning checkout as independently reviewed at its current
 * commit, the same marker planning writes after its own integration review.
 * @returns The reviewed commit.
 * @throws {Error} When the checkout has uncommitted changes, so no reviewed commit exists.
 */
export async function markDraftReviewed(record: PlanningRecord): Promise<string> {
  if (!(await statusClean(record.directory))) {
    throw new Error(
      `planning checkout ${record.directory} has uncommitted changes; nothing was marked reviewed`,
    )
  }
  const readyOid = await revParse(record.directory, "HEAD")
  // The record as it stands now, not as the repair was admitted with: nothing written since is lost.
  const current = (await listPlanningRecords(record.directory)).find(
    (candidate) => candidate.branch === record.branch,
  )
  await savePlanningRecord({ ...(current ?? record), readyOid, unresolved: undefined })
  return readyOid
}

/** Sentence punctuation or a directory slash trailing a referenced plan or slug. */
export const TRAILING_REFERENCE_PUNCTUATION = /[.!?/]+$/u

/** Approves a reviewed planning batch: an exact squash landing on the configured base, proved in a disposable checkout, retaining the planning branch. */
import { git, gitOk, WITHOUT_HOOKS } from "./git.ts"
import { checkoutAt, isAncestor, revParse } from "./gitRepository.ts"
import { diffNameOnly } from "./gitStatus.ts"
import { noop } from "./noop.ts"
import { PLAN_NUMBER_WIDTH } from "./patterns.ts"
import { existingPlans } from "./planNumbers.ts"
import {
  approvalPreflight,
  assertApprovalPreconditions,
  withApprovalCheckout,
} from "./planningApprovalChecks.ts"
import { approvalSubject, isRecordedLanding, unrecordedLanding } from "./planningLanding.ts"
import { listPlanningRecords, savePlanningRecord, selectPlanningRecord } from "./planningRecords.ts"
import type { PlanningRecord } from "./planningTypes.ts"
import { confinedToBatchPlans, validatePlanningRecord } from "./planningValidation.ts"

/** Progress and cancellation for a long approval proof run. */
interface ApprovalOptions {
  /** Milestones and proof evidence; cleanup failures are reported here, never thrown over the outcome. */
  log?: (message: string) => void
  /** Cancels preflight and execution witnesses; nothing lands once it is aborted. */
  signal?: AbortSignal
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

export type { ApprovalOptions }
export { approvePlanningBranch }

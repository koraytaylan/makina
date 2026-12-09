/** Approves a reviewed planning batch: an exact squash landing on the configured base, squashed and validated in a disposable checkout, retaining the planning branch. */

import { APPROVAL_NOT_STARTED_CLAUSE } from "./approvalWording.ts"
import { forwardBase } from "./baseForward.ts"
import { errorMessage } from "./errorMessage.ts"
import { git, gitOk } from "./git.ts"
import { BRANCH_REF_PREFIX, isAncestor, revParse } from "./gitRepository.ts"
import { diffNameOnly } from "./gitStatus.ts"
import { noop } from "./noop.ts"
import { PLAN_NUMBER_WIDTH } from "./patterns.ts"
import { existingPlans } from "./planNumbers.ts"
import { assertApprovalPreconditions, withApprovalCheckout } from "./planningApprovalChecks.ts"
import { approvalSubject, isRecordedLanding, unrecordedLanding } from "./planningLanding.ts"
import { listPlanningRecords, savePlanningRecord, selectPlanningRecord } from "./planningRecords.ts"
import type { PlanningRecord } from "./planningTypes.ts"
import { confinedToBatchPlans, validatePlanningRecord } from "./planningValidation.ts"
import { findSequentially } from "./sequential.ts"

/** Progress and cancellation for an approval run. */
interface ApprovalOptions {
  /** Milestones; cleanup failures are reported here, never thrown over the outcome. */
  log?: (message: string) => void
  /** Cancels the approval; nothing more lands once it is aborted. */
  signal?: AbortSignal
  /** Conversation-visible milestones of each batch's checks and landing, in the order they happen. */
  progress?: (message: string) => void
  /** Told the slugs of the plans a batch published, once it has landed and is recorded, never for a batch already approved. */
  published?: (slugs: readonly string[]) => void
  /** Told when a later batch's refusal or stop ended the run after an earlier batch landed. */
  halted?: () => void
}

/**
 * The batches an approval with `arg` lands, each after the pending batches it depends on: with no
 * argument every batch not yet approved, otherwise the one batch the argument names.
 * @throws {Error} When the argument selects no batch, or no argument leaves several approved ones.
 */
function selectApprovalBatches(records: PlanningRecord[], arg: string): PlanningRecord[] {
  if (!arg && records.some((record) => !record.approvedOid)) {
    return dependencyOrder(records.filter((record) => !record.approvedOid))
  }
  return dependencyOrder([selectPlanningRecord(records, arg)])
}

/**
 * Orders batches so each follows the other batches that provide a plan it depends on. A dependency
 * cycle keeps listing order, and its refusal then names the dangling plan.
 */
function dependencyOrder(batches: PlanningRecord[]): PlanningRecord[] {
  const remaining = [...batches]
  const ordered: PlanningRecord[] = []
  while (remaining.length > 0) {
    const ready = remaining.findIndex((record) => !dependsOnOther(record, remaining))
    ordered.push(...remaining.splice(Math.max(ready, 0), 1))
  }
  return ordered
}

/** True when a plan of `record` depends on a plan that another of `batches` provides. */
function dependsOnOther(record: PlanningRecord, batches: PlanningRecord[]): boolean {
  const others = batches.filter((other) => other !== record)
  return record.plans.some((plan) =>
    plan.dependsOn.some((slug) =>
      others.some((other) => other.plans.some((provided) => provided.slug === slug)),
    ),
  )
}

/**
 * Approve each batch in order. A refusal or a stop after an earlier landing ends the run and is
 * reported on its own line beside the batches already landed, which stay landed; the rest stay
 * unapproved.
 * @throws {Error} The first batch's refusal or stop.
 */
async function approvePlanningBatches(
  root: string,
  batches: PlanningRecord[],
  options: ApprovalOptions = {},
): Promise<string> {
  const reports: string[] = []
  await findSequentially(batches, async (record, index) => {
    options.progress?.(`Approving ${record.branch} (${index + 1} of ${batches.length})`)
    try {
      reports.push(await approvePlanningBranch(root, record.branch, options))
    } catch (error) {
      if (index === 0) {
        throw error
      }
      const later = batches.length - index - 1
      options.halted?.()
      reports.push(
        `Stopped at ${record.branch}: ${errorMessage(error)}; it and ${later} later batch(es) remain unapproved.`,
      )
      return true
    }
  })
  return reports.join("\n")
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
    record.readyOid !== (await revParse(root, `${BRANCH_REF_PREFIX}${record.branch}`))
  ) {
    throw new Error("planning branch is not independently reviewed at its current commit")
  }
  const { readyOid } = record
  if (record.approvedOid) {
    if (!(await isAncestor(root, record.approvedOid, `${BRANCH_REF_PREFIX}${record.baseBranch}`))) {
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
    options.published?.(planSlugs(record))
    return alreadyApproved(record, landed)
  }
  options.progress?.(`Checking ${record.branch} before landing: its readiness, base and checkout.`)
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
  log(`approval of ${record.branch} starts on ${base}`)
  options.progress?.(`Landing ${record.branch} on ${base}`)
  return await withApprovalCheckout(root, base, log, (directory) =>
    landApproval({ root, record, readyOid, base, directory, log, signal }, options),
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
 * Squash, validate and commit the batch in the approval checkout, then fast-forward the base
 * checkout to it ({@link forwardBase}: the person's uncommitted changes stay as they are, and a move
 * that would change a file holding one is refused) and record the verified landing. The batch's
 * plans are not re-proved here: the reviewed batch lands as reviewed.
 * @throws {Error} When the approval commit moved, or the base checkout could not be forwarded; then
 * nothing landed and nothing is recorded.
 */
async function landApproval(landing: ApprovalLanding, options: ApprovalOptions): Promise<string> {
  const { root, record, base, directory, signal } = landing
  const oid = await commitApproval(landing)
  // A stop requested before the fast-forward keeps the base where it is.
  signal?.throwIfAborted()
  if ((await revParse(directory, "HEAD")) !== oid) {
    throw new Error("approval commit moved before landing; nothing landed")
  }
  const forwarded = await forwardBase(root, { baseBranch: record.baseBranch, from: base, to: oid })
  if (forwarded.kind === "refused") {
    throw new Error(`approval of ${record.branch} did not land: ${forwarded.reason}`)
  }
  record.approvedOid = oid
  await savePlanningRecord(record)
  options.published?.(planSlugs(record))
  return `Approved ${record.branch}: squash-merged ${record.plans.length} plan(s) into ${record.baseBranch} as ${oid}; planning branch retained${APPROVAL_NOT_STARTED_CLAUSE}`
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
  await gitOk(directory, ["commit", "-m", approvalSubject(record)])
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

function planSlugs(record: PlanningRecord): string[] {
  return record.plans.map((plan) => plan.slug)
}

function alreadyApproved(record: PlanningRecord, oid: string): string {
  return `Already approved ${record.branch} as ${oid}; planning branch retained${APPROVAL_NOT_STARTED_CLAUSE}`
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
export { approvePlanningBatches, approvePlanningBranch, selectApprovalBatches }

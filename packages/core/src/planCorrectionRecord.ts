/**
 * The durable record of work under way in the plan checkout that nothing has accepted yet,
 * `Checkpoint.planCorrection`: the plan branch head the work started from, saved before a plan gate
 * correction's architect starts or before the host runs a gate's approved fix, and cleared only once
 * the work is accepted or the plan checkout is proven back at that head. A run that ended in between
 * left work nothing accepted (a correction's commit, its uncommitted changes, what its read-only
 * reviewer changed, or what a fix wrote), so the next run and the next recovery return the plan
 * checkout to the recorded head before they do anything else in it, as a feedback round returns it
 * to the commit its own record keeps.
 */
import {
  type CheckoutState,
  checkoutState,
  forceRestore,
  sameCheckout,
} from "./checkoutSnapshot.ts"
import { integrationCheckout, saveCheckpoint } from "./checkpoint.ts"
import type { Checkpoint, PlanCorrectionRecord } from "./checkpointTypes.ts"
import { errorMessage } from "./errorMessage.ts"
import { pathPresent } from "./fsPath.ts"
import { gitOk, shortOid } from "./git.ts"
import { BRANCH_REF_PREFIX, branchExists, branchHead } from "./gitRepository.ts"
import {
  assertOwnedCheckout,
  assertWorktreeUnregistered,
  type CheckoutPath,
} from "./recoverOwnership.ts"

/** The subject of the commit a plan gate correction is reviewed as, by which a later run knows that commit. */
const PLAN_GATE_CORRECTION_SUBJECT = "fix: correct the plan tree for its failing plan gates"

/** How the subject of the commit of a gate's approved fix starts; the names of its gates follow. */
const GATE_FIX_SUBJECT_LEAD = "chore: apply the approved fix of gate "

/** How the subject of a task's plan-amendment commit starts; the task id follows. */
const PLAN_AMENDMENT_SUBJECT_LEAD = "docs(plan): record architect-authorized amendment for task "

/**
 * Save `record` before the work it names starts: a plan gate correction's architect, or a gate's
 * approved fix. Work inside a feedback round adds no record: the round's own already returns the
 * plan branch to the commit it keeps.
 */
async function recordPlanCorrection(
  root: string,
  checkpoint: Checkpoint,
  record: PlanCorrectionRecord,
): Promise<void> {
  if (checkpoint.delivery?.round !== undefined) {
    return
  }
  checkpoint.planCorrection = record
  await saveCheckpoint(root, checkpoint)
}

/**
 * Clear the record of work that ended unaccepted, once the plan checkout is proven back at the state
 * `before` it. A checkout that cannot be read, or that differs, keeps the record for the next run.
 */
async function clearReturnedCorrection(
  root: string,
  checkpoint: Checkpoint,
  before: CheckoutState,
): Promise<void> {
  if (checkpoint.planCorrection === undefined) {
    return
  }
  try {
    if (!sameCheckout(before, await checkoutState(checkpoint.integrationWorktree))) {
      return
    }
  } catch {
    return
  }
  checkpoint.planCorrection = undefined
  await saveCheckpoint(root, checkpoint)
}

/** Whether `head` holds nothing after the recorded commit but the one commit the host made of the recorded work. */
async function onlyItsCommit(
  root: string,
  record: PlanCorrectionRecord,
  head: string,
): Promise<boolean> {
  if (head === record.kept) {
    return true
  }
  const [parents, subject = ""] = (await gitOk(root, ["log", "-1", "--format=%P%n%s", head])).split(
    "\n",
  )
  if (parents !== record.kept) {
    return false
  }
  if (record.fix) {
    return subject.startsWith(GATE_FIX_SUBJECT_LEAD)
  }
  if (record.amendment) {
    return subject.startsWith(PLAN_AMENDMENT_SUBJECT_LEAD)
  }
  return subject === PLAN_GATE_CORRECTION_SUBJECT
}

/** What a person runs to return the plan branch to `kept` themselves. */
function ownReturn(checkout: CheckoutPath, kept: string, present: boolean): string {
  if (present) {
    return `in ${checkout.path}: git reset --hard ${kept}, then git clean -fd`
  }
  return `git branch -f ${checkout.branch} ${kept}`
}

/** The recorded work and how its run ended, as every refusal of it starts. */
function unacceptedWork(checkpoint: Checkpoint, record: PlanCorrectionRecord): string {
  const at = shortOid(record.kept)
  if (record.fix) {
    return `the host ran a gate's approved fix on ${checkpoint.slug} at ${at} and its run ended before what the fix changed was committed or removed`
  }
  if (record.amendment) {
    return `a plan amendment of ${checkpoint.slug} started at ${at} and its run ended before the amendment settled`
  }
  return `a plan gate correction of ${checkpoint.slug} started at ${at} and its run ended before the acceptance of that correction was recorded`
}

/** The one commit the host makes of the recorded work, as a refusal names it. */
function itsCommit(record: PlanCorrectionRecord): string {
  if (record.fix) {
    return "the one commit the host made on it of what the fix changed"
  }
  if (record.amendment) {
    return "the one commit the host made on it for the plan amendment"
  }
  return "the one commit the host made on it for the correction's review"
}

/**
 * The refusal of a plan branch at `found.head` that holds more after the recorded commit than the
 * recorded work, of which nothing is discarded; undefined when it holds no more.
 */
async function heldRefusal(
  root: string,
  checkpoint: Checkpoint,
  checkout: CheckoutPath,
  found: { record: PlanCorrectionRecord; head: string; present: boolean },
): Promise<string | undefined> {
  const { record, head, present } = found
  if (await onlyItsCommit(root, record, head)) {
    return undefined
  }
  const { kept } = record
  return [
    `refused: ${unacceptedWork(checkpoint, record)},`,
    `but ${checkout.branch} is now at ${shortOid(head)}, which is neither that commit nor ${itsCommit(record)},`,
    "so the host discards nothing there; nothing was changed.",
    `Keep what you need from ${checkout.branch}, return it to ${kept} (${ownReturn(checkout, kept, present)}), then run the plan again`,
  ].join(" ")
}

/**
 * Why nothing is committed in the plan checkout at `path` while `checkpoint` records unaccepted work
 * there, with what a person runs to return it.
 */
function uncommittableRefusal(
  checkpoint: Checkpoint,
  record: PlanCorrectionRecord,
  path: string,
): string {
  const { kept } = record
  const at = shortOid(kept)
  let held = `a plan gate correction of ${checkpoint.slug} that started at ${at} and whose acceptance was not recorded`
  if (record.fix) {
    held = `what a gate's approved fix changed on ${checkpoint.slug} at ${at}, which the host neither committed nor removed`
  } else if (record.amendment) {
    held = `a plan amendment of ${checkpoint.slug} that started at ${at} and did not settle`
  }
  return `refused: ${path} may hold ${held}, so nothing in it is committed. Return it to ${kept} (in ${path}: git reset --hard ${kept}, then git clean -fd), then run the plan again`
}

/** Why nothing more is committed in a plan checkout a run could not return from the recorded work. */
function heldCheckout(record: PlanCorrectionRecord): string {
  if (record.fix) {
    return "the plan checkout holds what a gate's approved fix changed, which the host neither committed nor could remove, so nothing more is committed in it"
  }
  if (record.amendment) {
    return "the plan checkout holds an unsettled plan amendment that the host could not remove, so nothing more is committed in it"
  }
  return "the plan checkout holds a plan gate correction whose acceptance was never recorded and that the host could not remove, so nothing more is committed in it"
}

/** What a settled record says was done: the branch is back, and why nothing of the work is kept. */
function returnedNote(branch: string, record: PlanCorrectionRecord): string {
  const back = `${branch} is back at ${shortOid(record.kept)}`
  if (record.fix) {
    return `${back}, the commit the host ran a gate's approved fix on: its run ended before what the fix changed was committed or removed, so nothing of it is kept`
  }
  if (record.amendment) {
    return `${back}, the commit a plan amendment started from: its run ended before the amendment settled, so nothing of it is kept`
  }
  return `${back}, the commit a plan gate correction started from: its run ended before the acceptance of that correction was recorded, so nothing of it is kept`
}

/**
 * Return the present plan checkout to the recorded commit, discarding the recorded work's commit and
 * every uncommitted change, and prove it clean there afterwards.
 * @throws {Error} A refusal when the branch holds anything else after that commit, or the return failed.
 */
async function returnCheckout(
  root: string,
  checkpoint: Checkpoint,
  checkout: CheckoutPath,
  record: PlanCorrectionRecord,
): Promise<void> {
  const { kept } = record
  await assertOwnedCheckout(root, checkout, true)
  const found = await checkoutState(checkout.path)
  if (found.head === kept && found.clean) {
    return
  }
  const held = await heldRefusal(root, checkpoint, checkout, {
    record,
    head: found.head,
    present: true,
  })
  if (held !== undefined) {
    throw new Error(held)
  }
  let cause = "it is not clean at that commit afterwards"
  try {
    await forceRestore(checkout.path, checkout.branch, kept)
    const back = await checkoutState(checkout.path)
    if (back.head === kept && back.clean && back.branch === checkout.branch) {
      return
    }
  } catch (error) {
    cause = errorMessage(error)
  }
  throw new Error(
    `refused: ${unacceptedWork(checkpoint, record)}, and the host could not return ${checkout.path} to that commit (${cause}); nothing is committed there. Return it yourself (${ownReturn(checkout, kept, true)}), then run the plan again`,
  )
}

/**
 * Return the plan branch to the recorded commit when its checkout is gone: the branch alone can hold
 * the recorded work's commit, and a later run would attach a checkout at it.
 * @throws {Error} A refusal when the branch holds anything else after that commit, or is checked out elsewhere.
 */
async function returnBranch(
  root: string,
  checkpoint: Checkpoint,
  checkout: CheckoutPath,
  record: PlanCorrectionRecord,
): Promise<void> {
  await assertWorktreeUnregistered(root, checkout)
  if (!(await branchExists(root, checkout.branch))) {
    return
  }
  const head = await branchHead(root, checkout.branch)
  if (head === record.kept) {
    return
  }
  const held = await heldRefusal(root, checkpoint, checkout, { record, head, present: false })
  if (held !== undefined) {
    throw new Error(held)
  }
  await gitOk(root, ["update-ref", `${BRANCH_REF_PREFIX}${checkout.branch}`, record.kept, head])
}

/**
 * Settle the record of work in the plan checkout whose end was never proven, under the run lock and
 * before anything else is done there: the checkout returns to the head the work started from, proven
 * clean there, and the record is cleared. Only what such work leaves is discarded: the checkout's
 * uncommitted changes and the one commit the host made of it on the recorded head.
 * @returns What was done, for the caller to tell; undefined when nothing is recorded.
 * @throws {Error} A refusal that changes nothing when the plan branch holds anything else after the
 *   recorded head, such as a landing or a person's commit, or when the checkout could not be
 *   returned; the record stays, so nothing is committed there until a person has returned it.
 */
async function settlePlanCorrection(
  root: string,
  checkpoint: Checkpoint,
): Promise<string | undefined> {
  const record = checkpoint.planCorrection
  if (record === undefined) {
    return undefined
  }
  const checkout = integrationCheckout(root, checkpoint.slug)
  if (await pathPresent(checkout.path)) {
    await returnCheckout(root, checkpoint, checkout, record)
  } else {
    await returnBranch(root, checkpoint, checkout, record)
  }
  checkpoint.planCorrection = undefined
  await saveCheckpoint(root, checkpoint)
  return returnedNote(checkout.branch, record)
}

export {
  clearReturnedCorrection,
  GATE_FIX_SUBJECT_LEAD,
  heldCheckout,
  PLAN_AMENDMENT_SUBJECT_LEAD,
  PLAN_GATE_CORRECTION_SUBJECT,
  recordPlanCorrection,
  settlePlanCorrection,
  uncommittableRefusal,
}

/** Recovers a failed or stopped saved run onto the current base without starting workers or discarding preserved work. */
import { writeFile } from "node:fs/promises"
import { join } from "node:path"
import { loadCheckpoint, saveCheckpoint, slugDir } from "./checkpoint.ts"
import { acquireLock } from "./checkpointLock.ts"
import type { Checkpoint } from "./checkpointTypes.ts"
import { loadFactoryConfig } from "./config.ts"
import { asRefusal } from "./errorMessage.ts"
import { PRIVATE_FILE_MODE } from "./fsPath.ts"
import { gitOk, shortOid } from "./git.ts"
import { currentBranch, isAncestor, repositoryRoot, revParse } from "./gitRepository.ts"
import { statusClean } from "./gitStatus.ts"
import { commitTree } from "./gitTree.ts"
import { planRecordsDirty } from "./integrationEdits.ts"
import { settleLeftCheckouts } from "./leftCheckouts.ts"
import { loadPlan } from "./plan.ts"
import {
  PLAN_AUTHORIZATION_RECORD,
  PLAN_ROLLUP_RECORD,
  planRecordDir,
  requirePublishedPlan,
} from "./planPaths.ts"
import { amendmentToCarry, carryUntouchedAmendment } from "./recoverCarry.ts"
import {
  assertNoGitOperation,
  checkoutCurrent,
  checkoutsCurrent,
  type RecoveryCheckout,
  recoverablePhase,
} from "./recoverOwnership.ts"
import { commitVanished, reanchorRewrittenRun } from "./recoverRewritten.ts"
import { recoveryCheckouts } from "./recoveryCheckouts.ts"
import { amendmentDrift, assertNoAmendmentDrift } from "./recoveryTree.ts"
import { resolvePlanDir } from "./resolvePlanDir.ts"
import { showingStep } from "./runHold.ts"
import { inReviewRefusal } from "./runInReview.ts"
import { forEachSequentially } from "./sequential.ts"
import type { Plan } from "./types.ts"

/** How a baseline recovery treats an in-run amendment the published record has since changed. */
interface RecoveryOptions {
  /**
   * Set only inside a stopped-run repair, by the host after a pass or by the pass's
   * own architect through the repair tool: the repair's published record, which an
   * independent review then judges, supersedes the run's earlier in-run amendment
   * instead of refusing as drift.
   */
  repairSupersedesAmendment?: boolean
  /**
   * Set only by the host's own recovery after a repair pass: every unfinished task gets its
   * plan-amendment budget back, on the checkpoint read under the run lock.
   */
  refreshAmendments?: boolean
}

/** Recover stale run baselines without starting workers or discarding preserved implementation. */
async function recoverFactoryRun(
  directory: string,
  requested: string,
  options: RecoveryOptions = {},
): Promise<string> {
  const root = await repositoryRoot(directory)
  const dir = await resolvePlanDir(root, requested)
  // Publication is checked before the plan is parsed, as implementation admission does.
  await requirePublishedPlan(root, dir, "recovery")
  const plan = await loadPlan(dir)
  const release = await acquireLock(root, plan.slug)
  try {
    const step = {
      name: "Recovery",
      running: "Recovering the saved run",
      note: "Checking the saved run against the current base.",
    }
    return await showingStep({ root }, plan.slug, step, () => recoverLocked(root, plan, options))
  } finally {
    await release()
  }
}

/**
 * The host's own baseline recovery after a completed repair pass, so no repair
 * attempt has to re-pin the saved run onto the base its own commits advanced:
 * a failed or stopped saved run is recovered onto the current base, and a plan
 * record the repair changed supersedes the run's in-run amendment. Returns the
 * recovery report, or undefined when the plan has no recoverable saved run.
 */
async function recoverRepairedRun(root: string, slug: string): Promise<string | undefined> {
  const checkpoint = await loadCheckpoint(root, slug)
  if (!(checkpoint && recoverablePhase(checkpoint))) {
    return undefined
  }
  return await recoverFactoryRun(root, slug, {
    repairSupersedesAmendment: true,
    refreshAmendments: true,
  })
}

/**
 * A repair gives every unfinished task of the repaired run its plan-amendment budget back: the
 * repair is the step that may change the contract a spent amendment was authorized against, so a
 * spent amendment must not block the task it was meant to unblock. Finished tasks keep theirs.
 */
async function refreshAmendmentBudgets(root: string, checkpoint: Checkpoint): Promise<void> {
  let refreshed = (checkpoint.planGateCorrections ?? 0) > 0
  checkpoint.planGateCorrections = undefined
  for (const tstate of Object.values(checkpoint.tasks)) {
    if (tstate.stage !== "done" && (tstate.amendmentAttempts ?? 0) > 0) {
      tstate.amendmentAttempts = 0
      refreshed = true
    }
  }
  if (refreshed) {
    await saveCheckpoint(root, checkpoint)
  }
}

/**
 * Drop the run's in-run amendment pointer when a repair changed the published
 * plan record after it, so recovery refreshes records from that repaired
 * record. A record file the amendment changed that the repair left as the
 * saved base had it would be reverted by that, so the host first commits its
 * amended text into the published record itself, with every entry of the
 * amendment that the repair's own authorization record lacks; that commit stays when a
 * later step of the recovery refuses, and the next recovery finds it carried.
 * Without the repair option the drift still refuses in {@link recoveryContext}.
 * @returns The base to recover onto, whether the amendment was superseded, and the files carried.
 * @throws {Error} A `refused:` error naming the files when the amendment
 *   deleted one of them, which the host does not carry.
 */
async function supersedeAmendmentForRepair(
  root: string,
  checkpoint: Checkpoint,
  bases: { saved: string; current: string },
  options: RecoveryOptions,
): Promise<{ base: string; superseded: boolean; carried: string[] }> {
  const approved = checkpoint.planApproved
  const kept = { base: bases.current, superseded: false, carried: [] }
  if (!(options.repairSupersedesAmendment && approved)) {
    return kept
  }
  const drift = await amendmentDrift(
    root,
    checkpoint,
    { approved, saved: bases.saved },
    bases.current,
  )
  if (drift.length === 0) {
    return kept
  }
  const record = await amendmentToCarry(root, checkpoint.planDir, approved, bases)
  const carried = [...record.untouched]
  let base = bases.current
  if (carried.length > 0 || record.authorization !== undefined) {
    const head = await carryUntouchedAmendment(root, checkpoint.planDir, approved, record)
    if (head === undefined) {
      throw new Error(
        asRefusal(
          `the repaired published plan record would revert the run's in-run amendment ${shortOid(approved)} of ${carried.join(", ")}, which the repair left unchanged and the host cannot carry because the amendment deleted a file; carry each amended file, with its ${PLAN_AUTHORIZATION_RECORD} entry, into the published record before recovery`,
        ),
      )
    }
    if (record.authorization !== undefined) {
      carried.push(record.authorization.path)
    }
    base = head
  }
  checkpoint.planApproved = undefined
  return { base, superseded: true, carried }
}

/**
 * Judge an in-run amendment before a history rewrite's deleted saved base is re-pinned to `head`:
 * afterwards the published record would be its own reference. A repair supersedes instead.
 */
async function assertAmendmentOnDeletedBase(
  root: string,
  checkpoint: Checkpoint,
  head: string,
  options: RecoveryOptions,
): Promise<void> {
  const { base: saved, planApproved: approved } = checkpoint
  if (
    approved &&
    !options.repairSupersedesAmendment &&
    (await commitVanished(root, saved)) &&
    !(await commitVanished(root, approved))
  ) {
    await assertNoAmendmentDrift(root, checkpoint, { approved, saved }, head)
  }
}

/**
 * Refuses recovery unless the saved base branch is checked out and configured, the plan records
 * are clean, no Git operation is pending and the saved base is still an ancestor of HEAD, or
 * no longer exists at all after a history rewrite ({@link reanchorRewrittenRun} re-pins it).
 * Returns HEAD.
 */
async function assertRecoverableBase(
  root: string,
  plan: Plan,
  checkpoint: Checkpoint,
): Promise<string> {
  const config = await loadFactoryConfig(root)
  if (
    (await currentBranch(root)) !== config.baseBranch ||
    checkpoint.baseBranch !== config.baseBranch
  ) {
    throw new Error("refused: recovery must run on the saved, configured base branch")
  }
  if (await planRecordsDirty(root, planRecordDir(plan.slug), PLAN_ROLLUP_RECORD)) {
    throw new Error("refused: recovery requires clean published plan records")
  }
  await assertNoGitOperation(root)
  const base = await revParse(root, "HEAD")
  if (
    !(
      (await commitVanished(root, checkpoint.base)) ||
      (await isAncestor(root, checkpoint.base, base))
    )
  ) {
    throw new Error(
      `refused: saved base ${checkpoint.base} is no longer an ancestor of HEAD ${base}`,
    )
  }
  return base
}

/** What a recovery reports of the run's in-run amendment: the files carried, then the supersession. */
function amendmentNotes(superseded: boolean, carried: readonly string[]): string[] {
  const notes: string[] = []
  if (carried.length > 0) {
    notes.push(
      `the host carried the run's in-run amendment of ${carried.join(", ")} into the published record`,
    )
  }
  if (superseded) {
    notes.push("the repaired published plan record superseded the run's in-run amendment")
  }
  return notes
}

/**
 * The base's HEAD once the base is proven recoverable, and then the settlement of every checkout
 * the run left holding work nothing accepted, so no checkout is advanced on top of that work.
 * @throws {Error} The refusal of the base, or of a checkout that holds more than its record accounts for.
 */
async function settledBase(root: string, plan: Plan, checkpoint: Checkpoint) {
  const head = await assertRecoverableBase(root, plan, checkpoint)
  return { head, settled: await settleLeftCheckouts(root, checkpoint) }
}

/**
 * Advance every owned checkout onto the current base under the run lock. The
 * `recovery-<uuid>.json` backup is deliberately kept: it is the pre-recovery
 * evidence named in the returned report, which also names every checkout
 * reattachment and branch creation, even when the baseline was already current.
 */
async function recoverLocked(root: string, plan: Plan, options: RecoveryOptions): Promise<string> {
  const checkpoint = await loadCheckpoint(root, plan.slug)
  if (!checkpoint) {
    return `No saved run to recover for ${plan.slug}.`
  }
  if (!recoverablePhase(checkpoint)) {
    throw new Error(
      inReviewRefusal(checkpoint, "recovery") ??
        `refused: recovery requires a failed or stopped run, not ${checkpoint.phase}`,
    )
  }
  const { head, settled } = await settledBase(root, plan, checkpoint)
  if (options.refreshAmendments) {
    await refreshAmendmentBudgets(root, checkpoint)
  }
  const saved = structuredClone(checkpoint)
  const baseMoved = checkpoint.base !== head
  await assertAmendmentOnDeletedBase(root, checkpoint, head, options)
  const rewritten = await reanchorRewrittenRun(root, plan, checkpoint, { head, ...options })
  const { base, superseded, carried } = await supersedeAmendmentForRepair(
    root,
    checkpoint,
    { saved: saved.base, current: head },
    options,
  )
  const { checkouts, adopted, actions } = await recoveryCheckouts(root, plan, checkpoint, {
    base,
    mode: "recover",
  })
  actions.unshift(...settled, ...rewritten.notes, ...amendmentNotes(superseded, carried))
  const mutations = actions.map((action) => `; ${action}`).join("")
  if (
    !(superseded || rewritten.changed || baseMoved) &&
    adopted.size === 0 &&
    (await checkoutsCurrent(root, checkouts, base))
  ) {
    return `Saved baseline for ${plan.slug} is already current${mutations}.`
  }
  const backup = join(slugDir(root, plan.slug), `recovery-${crypto.randomUUID()}.json`)
  await writeFile(backup, `${JSON.stringify({ checkpoint: saved, checkouts }, null, 2)}\n`, {
    flag: "wx",
    mode: PRIVATE_FILE_MODE,
  })
  // Merged trees are preflighted; advance each checkout with its head and the base as parents.
  await forEachSequentially(checkouts, (checkout) => advanceCheckout(checkout, base))
  // A verified crash-window landing is adopted as the completion the checkpoint missed.
  for (const [id, landingOid] of adopted) {
    checkpoint.tasks[id] = { ...checkpoint.tasks[id], stage: "done", landingOid }
  }
  // Keep the cause named: the run is still failed until resumed, now on a recovered base.
  if (baseMoved && checkpoint.failureReason) {
    checkpoint.failureReason = `baseline recovered at ${base} (backup ${backup}); previous failure: ${checkpoint.failureReason}`
  }
  checkpoint.base = base
  await saveCheckpoint(root, checkpoint)
  let adoption: string
  if (adopted.size > 0) {
    adoption = `; adopted verified landing(s): ${[...adopted].map(([id, oid]) => `${id} at ${oid}`).join(", ")}`
  } else {
    adoption = ""
  }
  return `Recovered ${plan.slug} at ${base}; preserved task progress and all prior commits${adoption}${mutations}; backup: ${backup}; implementation was not started.`
}

/**
 * Fast-forward a checkout to its merged tree on a commit whose parents are its
 * head and `base`, unless it is already {@link checkoutCurrent}, so a recovered
 * checkout always has the pinned base in its history.
 */
async function advanceCheckout(checkout: RecoveryCheckout, base: string): Promise<void> {
  if (
    (await revParse(checkout.path, "HEAD")) !== checkout.head ||
    !(await statusClean(checkout.path))
  ) {
    throw new Error(`refused: checkout changed during recovery: ${checkout.path}`)
  }
  if (await checkoutCurrent(checkout.path, checkout, base)) {
    return
  }
  // The checkout head stays first parent so the fast-forward keeps its first-parent history.
  const commit = await commitTree(
    checkout.path,
    checkout.tree,
    [checkout.head, base],
    "fix(factory): recover published plan baseline",
  )
  await gitOk(checkout.path, ["merge", "--ff-only", commit])
  if (
    (await revParse(checkout.path, "HEAD^{tree}")) !== checkout.tree ||
    !(await statusClean(checkout.path))
  ) {
    throw new Error(`recovery verification failed: ${checkout.path}`)
  }
}

export { recoverFactoryRun, recoverRepairedRun, refreshAmendmentBudgets }

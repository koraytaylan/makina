/** Ownership, cleanliness and landing checks of the checkouts a saved run owns, shared by recovery, admission and preservation. */
import { namedPaths, planRecordsRefusal } from "./baseCheckout.ts"
import { integrationCheckout, taskCheckout } from "./checkpoint.ts"
import type { Checkpoint } from "./checkpointTypes.ts"
import { pathPresent } from "./fsPath.ts"
import { gitOk } from "./git.ts"
import {
  BRANCH_REF_PREFIX,
  branchExists,
  branchHead,
  currentBranch,
  gitCommonDir,
  headAndBranch,
  isAncestor,
  repositoryRoot,
  revParse,
} from "./gitRepository.ts"
import { dirtyPaths } from "./gitStatus.ts"
import { listWorktrees, parseWorktreeListing } from "./gitWorktree.ts"
import { integrationEditsFingerprint } from "./integrationEdits.ts"
import { planRecordDir } from "./planPaths.ts"
import { forEachSequentially } from "./sequential.ts"
import { assertLeftCheckoutReturned, type TaskCheckoutPath } from "./taskCheckoutLeft.ts"
import type { Plan, Task } from "./types.ts"

type CheckoutPath = Pick<RecoveryCheckout, "path" | "branch"> & Pick<TaskCheckoutPath, "left">

/** A pending task's owned checkout, carrying the published task it was derived from. */
interface PendingCheckoutPath {
  task: Task
  checkout: CheckoutPath
}

/** Every checkout a saved run owns: its integration checkout and each pending task's checkout. */
interface RunCheckoutPaths {
  integration: CheckoutPath
  pending: PendingCheckoutPath[]
}

/** Checkpoint phases whose saved run is settled, so its work may be recovered or resumed. */
const RECOVERABLE_PHASES: readonly Checkpoint["phase"][] = ["failed", "stopped"]

/** Whether a saved run has settled in a phase that admits recovery or resumed integration edits. */
function recoverablePhase(checkpoint: Checkpoint): boolean {
  return RECOVERABLE_PHASES.includes(checkpoint.phase)
}

interface RecoveryCheckout {
  path: string
  branch: string
  head: string
  tree: string
}

/** Every Git marker of an operation that would make an owned checkout unsafe to judge or move. */
const GIT_OPERATION_MARKERS = [
  "MERGE_HEAD",
  "CHERRY_PICK_HEAD",
  "REVERT_HEAD",
  "rebase-merge",
  "rebase-apply",
  "sequencer",
  "BISECT_LOG",
] as const

/**
 * The integration head a read-only judgement pins: the checkout's HEAD when it
 * exists, otherwise its preserved plan branch (which resume reattaches),
 * otherwise the pinned base (from which resume creates the branch). A missing
 * checkout Git still registers, or whose branch is checked out elsewhere, is refused.
 */
async function admittedIntegrationHead(
  root: string,
  checkout: CheckoutPath,
  pinnedBase: string,
): Promise<string> {
  if (await pathPresent(checkout.path)) {
    return revParse(checkout.path, "HEAD")
  }
  await assertWorktreeUnregistered(root, checkout)
  if (await branchExists(root, checkout.branch)) {
    return branchHead(root, checkout.branch)
  }
  return pinnedBase
}

/**
 * Fail closed unless the base checkout still sits on the expected branch and head with its plan
 * records committed. Every other uncommitted change there is the person's and is never judged.
 * @param when Names the phase being guarded, so a stop reports its actual cause.
 */
async function assertBaselineCheckout(
  root: string,
  branch: string,
  head: string,
  when: string,
): Promise<void> {
  const checkout = await headAndBranch(root)
  if (
    (checkout?.branch ?? (await currentBranch(root))) !== branch ||
    (checkout?.head ?? (await revParse(root, "HEAD"))) !== head
  ) {
    throw new Error(`Execution baseline checkout changed ${when}`)
  }
  const records = await planRecordsRefusal(root)
  if (records !== undefined) {
    throw new Error(`Execution baseline checkout changed ${when}: ${records}`)
  }
}

/**
 * Whether uncommitted changes in `checkout` are a settled run's own to resume from: the plan
 * checkout of a run whose tasks have all landed, or, whatever tasks remain, the plan checkout a
 * recorded plan gate correction left, which the next run returns under its lock.
 */
function resumableIntegrationEdits(
  plan: Plan,
  checkpoint: Checkpoint,
  checkout: CheckoutPath,
): boolean {
  return (
    recoverablePhase(checkpoint) &&
    checkout.path === checkpoint.integrationWorktree &&
    checkout.branch === checkpoint.planBranch &&
    (checkpoint.planCorrection !== undefined ||
      (plan.tasks.some((task) => !task.gated) &&
        plan.tasks.every((task) => task.gated || checkpoint.tasks[task.id]?.stage === "done") &&
        Object.values(checkpoint.tasks).every((task) => task.stage === "done")))
  )
}

/** Callers first run {@link recoveryCheckoutPaths}, which refuses saved tasks absent from the plan. */
async function verifyProgress(
  root: string,
  plan: Plan,
  checkpoint: Checkpoint,
  heads: { base: string; integration: string },
): Promise<void> {
  await forEachSequentially(Object.entries(checkpoint.tasks), async ([id, progress]) => {
    if (progress.stage !== "done") {
      return
    }
    if (!progress.landingOid) {
      throw new Error(`refused: saved completion for ${id} has no landing OID`)
    }
    // Task acceptance lands on the integration branch, not the published base.
    // Publishing these statuses early would falsely release downstream plans.
    if (!(await isAncestor(root, progress.landingOid, heads.integration))) {
      throw new Error(
        `refused: landing ${progress.landingOid} of task ${id} is not on the integration branch`,
      )
    }
  })
  const completed = plan.tasks.filter((task) => task.status === "done")
  await forEachSequentially(completed, async (task) => {
    if (!task.mergedAs) {
      throw new Error(`refused: completed task ${task.id} has no landing OID`)
    }
    if (!(await isAncestor(root, task.mergedAs, heads.base))) {
      throw new Error(
        `refused: landing ${task.mergedAs} of completed task ${task.id} is not on the base`,
      )
    }
  })
}

/** A missing task checkout must not still be registered, nor its branch checked out elsewhere. */
async function assertWorktreeUnregistered(root: string, checkout: CheckoutPath): Promise<void> {
  const records = parseWorktreeListing(await listWorktrees(root))
  if (records.some((record) => record.path === checkout.path)) {
    throw new Error(
      `refused: checkout is missing but still registered with Git; prune the stale worktree before repair: ${checkout.path}`,
    )
  }
  if (records.some((record) => record.branch === `${BRANCH_REF_PREFIX}${checkout.branch}`)) {
    throw new Error(
      `refused: owned branch ${checkout.branch} is checked out outside its factory checkout`,
    )
  }
}

/**
 * The checkouts a saved run owns, in checkpoint order, each paired with the task it serves.
 * @throws {Error} When a saved task is absent from the plan or a saved checkout is outside factory ownership.
 */
function recoveryCheckoutPaths(root: string, plan: Plan, checkpoint: Checkpoint): RunCheckoutPaths {
  const published = new Map(plan.tasks.map((task) => [task.id, task]))
  const saved = Object.entries(checkpoint.tasks).map(([id, progress]) => {
    const task = published.get(id)
    if (!task) {
      throw new Error(`refused: saved task ${id} is absent from the published plan`)
    }
    return { task, progress }
  })
  const integration = integrationCheckout(root, plan.slug)
  if (
    checkpoint.planBranch !== integration.branch ||
    checkpoint.integrationWorktree !== integration.path ||
    checkpoint.planDir !== planRecordDir(plan.slug)
  ) {
    throw new Error("refused: saved integration checkout is outside factory ownership")
  }
  return {
    integration,
    pending: saved
      .filter(({ progress }) => progress.stage !== "done")
      .map(({ task, progress }) => {
        const expected = taskCheckout(root, plan.slug, task.id)
        if (progress.worktree !== expected.path || progress.branch !== expected.branch) {
          throw new Error(`refused: saved task ${task.id} is outside factory ownership`)
        }
        return { task, checkout: { ...expected, left: progress.checkoutLeft } }
      }),
  }
}

/**
 * Whether a checkout already holds its merged tree and descends from `base`;
 * an equal tree alone is not current, because the factory refuses to reattach a
 * plan branch that does not descend from the pinned base.
 */
async function checkoutCurrent(
  root: string,
  checkout: RecoveryCheckout,
  base: string,
): Promise<boolean> {
  return (
    checkout.tree === (await revParse(root, `${checkout.head}^{tree}`)) &&
    (await isAncestor(root, base, checkout.head))
  )
}

async function checkoutsCurrent(
  root: string,
  checkouts: RecoveryCheckout[],
  base: string,
): Promise<boolean> {
  const current = await Promise.all(checkouts.map((c) => checkoutCurrent(root, c, base)))
  return current.every(Boolean)
}

/**
 * Prove a present checkout is the run's own, with no Git operation under way, and clean.
 * @returns The fingerprint of its uncommitted edits when `allowIntegrationEdits` admits them.
 * @throws {Error} A refusal of a checkout that is missing, not owned, dirty, or left as found by the
 *   host and not proven returned.
 */
async function assertOwnedCheckout(
  root: string,
  checkout: CheckoutPath,
  allowIntegrationEdits = false,
): Promise<string | undefined> {
  if (!(await pathPresent(checkout.path))) {
    throw new Error(`refused: checkout is missing: ${checkout.path}`)
  }
  // A mark the host left judges first, wherever the checkout was left, and names what returns it.
  await assertLeftCheckoutReturned(root, checkout)
  if (
    (await repositoryRoot(checkout.path)) !== checkout.path ||
    (await currentBranch(checkout.path)) !== checkout.branch ||
    (await gitCommonDir(root)) !== (await gitCommonDir(checkout.path))
  ) {
    throw new Error(`refused: checkout is outside factory ownership: ${checkout.path}`)
  }
  await assertNoGitOperation(checkout.path)
  const dirty = await dirtyPaths(checkout.path)
  if (dirty.length === 0) {
    return
  }
  if (allowIntegrationEdits) {
    return integrationEditsFingerprint(checkout.path)
  }
  throw new Error(dirtyCheckoutRefusal(checkout, dirty))
}

/**
 * The refusal of a dirty owned checkout. It names the uncommitted paths and the
 * one way to clear them, because the repair that most often leaves one is a
 * later pass of the same repair: without that, it reads the change as the
 * task's own unlanded work and leaves it, so recovery refuses again.
 */
function dirtyCheckoutRefusal(checkout: CheckoutPath, dirty: string[]): string {
  const paths = namedPaths(dirty)
  return [
    `refused: checkout is dirty and has no resumable integration edits: ${checkout.path}`,
    `(uncommitted change ${paths}).`,
    `A repair's proof change belongs in a commit: commit it on ${checkout.branch} in that checkout before recovery;`,
    "recovery never commits or discards a checkout's uncommitted changes.",
  ].join(" ")
}

async function assertNoGitOperation(path: string): Promise<void> {
  // One rev-parse prints every marker path, one per line, in argument order.
  const paths = (
    await gitOk(path, [
      "rev-parse",
      "--path-format=absolute",
      ...GIT_OPERATION_MARKERS.flatMap((name) => ["--git-path", name]),
    ])
  )
    .trimEnd()
    .split("\n")
  if (paths.length !== GIT_OPERATION_MARKERS.length) {
    throw new Error(`refused: cannot resolve Git operation markers in ${path}`)
  }
  const present = await Promise.all(paths.map(pathPresent))
  const marker = GIT_OPERATION_MARKERS.find((_, index) => present[index])
  if (marker) {
    throw new Error(`refused: unresolved Git operation in ${path}: ${marker}`)
  }
}

export type { CheckoutPath, RecoveryCheckout }
export {
  admittedIntegrationHead,
  assertBaselineCheckout,
  assertNoGitOperation,
  assertOwnedCheckout,
  assertWorktreeUnregistered,
  checkoutCurrent,
  checkoutsCurrent,
  recoverablePhase,
  recoveryCheckoutPaths,
  resumableIntegrationEdits,
  verifyProgress,
}

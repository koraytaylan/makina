/**
 * The mark of a task checkout the host left as it found it (`TaskCheckpoint.checkoutLeft`): a
 * read-only role changed the checkout and the host could not return it to the snapshot it had
 * vouched for, or the host could not confirm that role's session stopped. The mark is kept on the
 * task's checkpoint state, which the task's drive, a conflict replay and every later run share, so
 * nothing is committed in that checkout until it is proven clean at the commit the mark records: at
 * a locked start (a run's admission or a recovery), or at a person's retry of the task in its live
 * run, unless the mark names a session that may still write there.
 */
import { saveCheckpoint, taskCheckout } from "./checkpoint.ts"
import type { Checkpoint, LeftCheckoutRecord, TaskCheckpoint } from "./checkpointTypes.ts"
import { shellQuote } from "./execution.ts"
import type { FactoryDeps, TaskRunContext } from "./factoryTypes.ts"
import { pathPresent } from "./fsPath.ts"
import { shortOid } from "./git.ts"
import { branchExists, branchHead, checkoutAt } from "./gitRepository.ts"
import { registeredWorktree } from "./gitWorktree.ts"
import { mapSequentially } from "./sequential.ts"

/** A task's owned checkout, with the mark its checkpoint keeps of it. */
interface TaskCheckoutPath {
  path: string
  branch: string
  /** Set while the host leaves this checkout as it found it. */
  left?: LeftCheckoutRecord | undefined
}

/**
 * Mark a task's checkout as left as found and save the mark, so every commit of that checkout is
 * refused from here on: the failure and stop records of this drive, and the setup of a later one.
 * @returns The mark the checkpoint keeps. A checkout that is already marked keeps one mark: its commit and first session stay, and each
 * reason it does not state yet joins its own.
 */
async function markCheckoutLeft(
  run: { root: string; checkpoint: Checkpoint; tstate: TaskCheckpoint },
  left: LeftCheckoutRecord,
): Promise<LeftCheckoutRecord> {
  const { tstate } = run
  const known = tstate.checkoutLeft
  let mark = left
  if (known !== undefined) {
    const session = known.session ?? left.session
    mark = {
      ...known,
      ...(session !== undefined && { session }),
      ...(!known.reason.includes(left.reason) && {
        reason: `${known.reason}; also ${left.reason}`,
      }),
    }
  }
  tstate.checkoutLeft = mark
  await saveCheckpoint(run.root, run.checkpoint)
  return mark
}

/**
 * Whether nothing is left of what a mark records: the checkout is clean on its branch at the commit
 * the mark names, or it is gone and its branch holds no commit past that one.
 */
async function leftCheckoutReturned(
  root: string,
  checkout: TaskCheckoutPath,
  left: LeftCheckoutRecord,
): Promise<boolean> {
  if (await pathPresent(checkout.path)) {
    return checkoutAt(checkout.path, { branch: checkout.branch, head: left.head })
  }
  return (
    !(await branchExists(root, checkout.branch)) ||
    (await branchHead(root, checkout.branch)) === left.head
  )
}

/**
 * The commands, run in the checkout, that put it on its own task branch at the commit the mark
 * names whichever branch it was left on, or whether its branch still exists, and remove what is
 * untracked. They drop what the task branch holds past that commit.
 */
function returnCommands(branch: string, head: string): string {
  return `git checkout -f -B ${branch} ${head}, then git clean -fd`
}

/**
 * The commands, run from the repository root, that put a task branch whose checkout is gone back at
 * the commit its mark names, dropping what the branch holds past it. Only a checkout still registered
 * with Git needs removal before Git will move the branch it claims.
 */
function returnBranchCommands(branch: string, head: string, registered?: string): string[] {
  const commands = [`git branch -f ${branch} ${head}`]
  if (registered !== undefined) {
    commands.unshift(`git worktree remove ${shellQuote(registered)}`)
  }
  return commands
}

async function currentRefusal(root: string, checkout: TaskCheckoutPath, left: LeftCheckoutRecord) {
  if (await pathPresent(checkout.path)) {
    return leftCheckoutRefusal(checkout, left)
  }
  const registered = await registeredWorktree(root, checkout.path)
  return leftCheckoutRefusal(checkout, left, false, registered?.path)
}

/**
 * The refusal of a checkout the host left as found: where it is, what happened and what a person
 * does, in the checkout while it exists and from the repository root once it is gone. A mark that
 * names a session not confirmed stopped says that only a later run uses the checkout again.
 */
function leftCheckoutRefusal(
  checkout: TaskCheckoutPath,
  left: LeftCheckoutRecord,
  present = true,
  registered?: string,
): string {
  const lead = `refused: the host left the checkout ${checkout.path} of ${checkout.branch} as it found it and commits nothing in it: ${left.reason}`
  const drop = `dropping whatever ${checkout.branch} holds past it`
  let returned = `return it to ${left.head}, ${drop} (in that checkout: ${returnCommands(checkout.branch, left.head)}) and run the plan again`
  if (!present) {
    returned = `return ${checkout.branch} to ${left.head}, ${drop} (from the repository root: ${returnBranchCommands(checkout.branch, left.head, registered).join(", then ")}) and run the plan again`
  }
  if (left.session === undefined) {
    return `${lead}. Inspect what it holds, then ${returned} or retry the task; a clean checkout at that commit is used again`
  }
  return `${lead}. That session may still write there, so no retry of the task in the run that left it uses the checkout. Once that run has ended, inspect what the checkout holds, then ${returned}; a clean checkout at that commit is used again`
}

/**
 * Refuse a marked checkout that is not proven returned; an unmarked one passes.
 * @throws {Error} The refusal of {@link leftCheckoutRefusal}.
 */
async function assertLeftCheckoutReturned(root: string, checkout: TaskCheckoutPath): Promise<void> {
  const { left } = checkout
  if (left !== undefined && !(await leftCheckoutReturned(root, checkout, left))) {
    throw new Error(leftCheckoutRefusal(checkout, left))
  }
}

/**
 * How a settle clears marks. `keepsSessionMarks` leaves a mark that names a session not confirmed
 * stopped, whatever its checkout holds, for a settle that runs while that session may still write.
 */
interface ClearOptions {
  keepsSessionMarks?: true
}

/** Clear a task's mark once its checkout is proven returned, with the note of it; nothing otherwise. */
async function clearReturnedCheckout(
  root: string,
  checkpoint: Checkpoint,
  id: string,
  options: ClearOptions = {},
): Promise<string | undefined> {
  const tstate = checkpoint.tasks[id]
  const left = tstate?.checkoutLeft
  if (tstate === undefined || left === undefined) {
    return
  }
  if (options.keepsSessionMarks && left.session !== undefined) {
    return
  }
  if (!(await leftCheckoutReturned(root, taskCheckout(root, checkpoint.slug, id), left))) {
    return
  }
  tstate.checkoutLeft = undefined
  await saveCheckpoint(root, checkpoint)
  return `task ${id}: its checkout is clean at ${shortOid(left.head)}, the commit the host had left it at, so it is used again`
}

/**
 * What a person's retry of a failed task in its live run is answered with while the task's checkout
 * is marked: nothing once the checkout is proven returned, which clears the mark, and the refusal
 * until then. A mark that names a session is refused whatever the checkout holds, since a clean
 * checkout proves nothing while that session may still write there.
 */
async function leftCheckoutRetryRefusal(
  { root, log }: Pick<FactoryDeps, "root" | "log">,
  checkpoint: Checkpoint,
  id: string,
): Promise<string | undefined> {
  const left = checkpoint.tasks[id]?.checkoutLeft
  if (left === undefined) {
    return undefined
  }
  const cleared = await clearReturnedCheckout(root, checkpoint, id, { keepsSessionMarks: true })
  if (cleared !== undefined) {
    log(cleared)
    return undefined
  }
  const checkout = taskCheckout(root, checkpoint.slug, id)
  return await currentRefusal(root, checkout, left)
}

/**
 * Refuse a task's setup in a checkout the host left as found, so no claim, retry or review snapshot
 * is committed in it. A mark is cleared by the proof of a locked start or of a person's retry,
 * never by the setup that would use the checkout.
 * @throws {Error} The refusal of {@link leftCheckoutRefusal}.
 */
function assertCheckoutNotLeft(context: TaskRunContext): void {
  const { tstate, worktree, taskBranch } = context
  if (tstate.checkoutLeft !== undefined) {
    throw new Error(
      leftCheckoutRefusal({ path: worktree, branch: taskBranch }, tstate.checkoutLeft),
    )
  }
}

/**
 * Clear the mark of every task whose checkout is proven returned, at a locked start: a run's
 * admission or a recovery, under the run lock. A mark that is not proven stays, and the owner of its
 * checkout refuses it.
 * @returns One note for each mark cleared.
 */
async function clearReturnedCheckouts(
  root: string,
  checkpoint: Checkpoint,
  options: ClearOptions = {},
): Promise<string[]> {
  const notes = await mapSequentially(Object.keys(checkpoint.tasks), (id) =>
    clearReturnedCheckout(root, checkpoint, id, options),
  )
  return notes.filter((note) => note !== undefined)
}

/** The refusal of the first task checkout `checkpoint` marks as left; undefined when it marks none. */
async function markedCheckoutRefusal(
  root: string,
  checkpoint: Checkpoint,
): Promise<string | undefined> {
  const marked = Object.entries(checkpoint.tasks).find(
    ([, { checkoutLeft }]) => checkoutLeft !== undefined,
  )
  const left = marked?.[1].checkoutLeft
  if (marked === undefined || left === undefined) {
    return undefined
  }
  const checkout = taskCheckout(root, checkpoint.slug, marked[0])
  return await currentRefusal(root, checkout, left)
}

export type { ClearOptions, TaskCheckoutPath }
export {
  assertCheckoutNotLeft,
  assertLeftCheckoutReturned,
  clearReturnedCheckouts,
  leftCheckoutRefusal,
  leftCheckoutRetryRefusal,
  markCheckoutLeft,
  markedCheckoutRefusal,
  returnBranchCommands,
  returnCommands,
}

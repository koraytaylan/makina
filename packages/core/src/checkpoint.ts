import { mkdir, readdir, readFile } from "node:fs/promises"
import { join } from "node:path"
import type { Checkpoint, TaskCheckpoint } from "./checkpointTypes.ts"
import { checkpointDeliveryIssue, validCheckpoint } from "./checkpointValidate.ts"
import { compareCodeUnits } from "./compare.ts"
import { errorMessage } from "./errorMessage.ts"
import {
  PRIVATE_DIRECTORY_MODE,
  PRIVATE_FILE_MODE,
  unlessMissing,
  writeFileAtomic,
} from "./fsPath.ts"
import { FACTORY_STATE_PATH } from "./gitStatus.ts"
import { InvalidCheckpointError } from "./invalidCheckpointError.ts"
import { journalCheckpoint } from "./journal.ts"
import { parseJsonTextOrError } from "./jsonSpans.ts"
import { INTEGRATION_CHECKOUT_NAME } from "./planFrontmatter.ts"
import { runVerificationTotals } from "./runTiming.ts"
import { createKeyedSerializer } from "./sequential.ts"

/** The checkpoint file name inside each plan's factory state directory. */
const CHECKPOINT_FILE = "state.json"

/** Refusal prefix of a checkpoint that cannot be read; no later load repairs it, so it never keeps a resume marker. */
const INVALID_CHECKPOINT_REFUSAL = "refused: invalid factory checkpoint"

/** Branch namespace of each plan's integration branch, `plan/<slug>`. */
const PLAN_BRANCH_PREFIX = "plan/"

/** Branch namespace for isolated planning branches, `plans/<slug>`. */
const PLANNING_BRANCH_PREFIX = "plans/"

/** Branch namespace of the host's per-task branches, `makina/<slug>/<task id>`. */
const TASK_BRANCH_PREFIX = "makina/"

/** Directory under a plan's state directory that holds the run's worktrees. */
const WORKTREES_DIR = "wt"

/** Repository-local directory for gitignored run state and worktrees. */
function factoryDir(root: string): string {
  return join(root, FACTORY_STATE_PATH)
}

/**
 * Directory names under the factory state directory, in code-unit order. Only a
 * missing state directory yields none; any other listing failure is rethrown so
 * repair scoping and record snapshots fail closed.
 * @throws {Error} When the state directory exists but cannot be listed.
 */
async function factoryStateSlugs(root: string): Promise<string[]> {
  const entries = await unlessMissing(readdir(factoryDir(root), { withFileTypes: true }), [])
  return entries
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort(compareCodeUnits)
}

/** State directory for a validated plan slug. */
function slugDir(root: string, slug: string): string {
  return join(factoryDir(root), slug)
}

/** A host-owned checkout: its worktree path and the branch checked out there. */
interface OwnedCheckout {
  path: string
  branch: string
}

/** The integration branch a run of a validated plan slug owns. */
function planBranchName(slug: string): string {
  return `${PLAN_BRANCH_PREFIX}${slug}`
}

/** The branch a run of a validated plan slug owns for one task. */
function taskBranchName(slug: string, id: string): string {
  return `${TASK_BRANCH_PREFIX}${slug}/${id}`
}

/** The integration worktree a run of a validated plan slug owns. */
function integrationWorktreePath(root: string, slug: string): string {
  return join(slugDir(root, slug), WORKTREES_DIR, INTEGRATION_CHECKOUT_NAME)
}

/** The worktree a run of a validated plan slug owns for one task. */
function taskWorktreePath(root: string, slug: string, id: string): string {
  return join(slugDir(root, slug), WORKTREES_DIR, id)
}

/** The integration checkout, worktree and branch, a run of a validated plan slug owns. */
function integrationCheckout(root: string, slug: string): OwnedCheckout {
  return { path: integrationWorktreePath(root, slug), branch: planBranchName(slug) }
}

/** The checkout, worktree and branch, a run of a validated plan slug owns for one task. */
function taskCheckout(root: string, slug: string, id: string): OwnedCheckout {
  return { path: taskWorktreePath(root, slug, id), branch: taskBranchName(slug, id) }
}

/** Run lock path for a validated plan slug. */
function runLockPath(root: string, slug: string): string {
  return join(slugDir(root, slug), "run.lock")
}

/** Lock an implementation start holds while it is admitted, until its run lock exists or the start ends. */
function admissionLockPath(root: string, slug: string): string {
  return join(slugDir(root, slug), "admission.lock")
}

/** Lock a failed run's automatic repair holds, so stop routes can reach it without a run lock. */
function selfRepairLockPath(root: string, slug: string): string {
  return join(slugDir(root, slug), "self-repair.lock")
}

/**
 * Lock a repair a person started holds over each plan it repairs while it works, so a stop can
 * reach it though no run lock exists; the repair removes the marker it consumed when it ends.
 */
function repairLockPath(root: string, slug: string): string {
  return join(slugDir(root, slug), "repair.lock")
}

/**
 * Kill-switch marker for one run. The run-control stop monitor polls it and
 * immediately interrupts every role session through the host cancellation API;
 * scheduler checks of the same marker are only a secondary backstop, never the
 * point where a stop takes effect.
 */
function stopRequestPath(root: string, slug: string): string {
  return join(slugDir(root, slug), "stop.requested")
}

/**
 * Read a resumable snapshot, returning undefined only when the file is missing.
 * Malformed state or a mismatched slug refuses the run rather than resetting it.
 * @throws {InvalidCheckpointError} When the file is not a valid checkpoint of the plan.
 * @throws {Error} When the file exists but cannot be read.
 */
async function loadCheckpoint(root: string, slug: string): Promise<Checkpoint | undefined> {
  const path = join(slugDir(root, slug), CHECKPOINT_FILE)
  const text = await unlessMissing(readFile(path, "utf8"))
  if (text === undefined) {
    return undefined
  }
  const parsed = parseJsonTextOrError(text)
  if ("error" in parsed) {
    throw invalidCheckpoint(path, parsed.error)
  }
  if (!validCheckpoint(parsed.value, slug)) {
    const issue = checkpointDeliveryIssue(parsed.value) ?? "invalid checkpoint shape"
    throw invalidCheckpoint(path, new Error(issue))
  }
  return parsed.value as Checkpoint
}

function invalidCheckpoint(path: string, cause: unknown): InvalidCheckpointError {
  return new InvalidCheckpointError(
    `${INVALID_CHECKPOINT_REFUSAL} at ${path}: ${errorMessage(cause)}`,
    { cause },
  )
}

/** Serializes checkpoint writes per run directory; an idle run's queue removes itself. */
const checkpointWrites = createKeyedSerializer()

/**
 * Refresh updatedAt and capture the snapshot before queuing an atomic, durable file replacement.
 * Writes to the same run are serialized; a rejected write does not block later saves.
 */
function saveCheckpoint(root: string, checkpoint: Checkpoint): Promise<void> {
  const dir = slugDir(root, checkpoint.slug)
  checkpoint.updatedAt = Date.now()
  const verification = runVerificationTotals(checkpoint.slug)
  if (verification !== undefined) {
    checkpoint.verification = verification
  }
  const text = `${JSON.stringify(checkpoint, null, 2)}\n`
  journalCheckpoint(checkpoint)
  return checkpointWrites.run(dir, () => writeCheckpoint(dir, text))
}

/**
 * Replace the checkpoint file durably, so a crash or power loss leaves either the
 * previous or the new complete snapshot.
 */
async function writeCheckpoint(dir: string, text: string): Promise<void> {
  await mkdir(dir, { recursive: true, mode: PRIVATE_DIRECTORY_MODE })
  await writeFileAtomic(join(dir, CHECKPOINT_FILE), text, {
    durable: true,
    mode: PRIVATE_FILE_MODE,
  })
}

/** A newly registered task's state: no attempt spent and no checkout or branch assigned. */
function registeredTask(): TaskCheckpoint {
  return {
    stage: "registered",
    transientRetries: 0,
    gateAttempts: 0,
    reviewAttempts: 0,
    mergeAttempts: 0,
    worktree: "",
    branch: "",
  }
}

/** Return mutable task state, registering it in the checkpoint when first accessed. */
function taskState(checkpoint: Checkpoint, taskId: string): TaskCheckpoint {
  const existing = checkpoint.tasks[taskId]
  if (existing) {
    return existing
  }
  const state = registeredTask()
  checkpoint.tasks[taskId] = state
  return state
}

export {
  admissionLockPath,
  CHECKPOINT_FILE,
  factoryDir,
  factoryStateSlugs,
  integrationCheckout,
  integrationWorktreePath,
  loadCheckpoint,
  PLAN_BRANCH_PREFIX,
  PLANNING_BRANCH_PREFIX,
  planBranchName,
  registeredTask,
  repairLockPath,
  runLockPath,
  saveCheckpoint,
  selfRepairLockPath,
  slugDir,
  stopRequestPath,
  TASK_BRANCH_PREFIX,
  taskBranchName,
  taskCheckout,
  taskState,
  taskWorktreePath,
}

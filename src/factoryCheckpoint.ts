import { integrationWorktreePath, planBranchName, saveCheckpoint } from "./checkpoint.ts"
import type { Checkpoint } from "./checkpointTypes.ts"
import { INVOKING_SESSION_ID_KEY } from "./externalKeys.ts"
import type { FactoryDeps } from "./factoryTypes.ts"
import { pathPresent } from "./fsPath.ts"
import { branchExists, branchHead } from "./gitRepository.ts"

/**
 * Whether the local settings migration may commit on the base: only before a
 * run exists at all, with no checkpoint, no leftover plan branch and no
 * integration checkout. A resumed run must never add a base commit because
 * saved landings pin that base, and a leftover branch is judged against the
 * base a fresh checkpoint pins, so moving the base first would refuse the run
 * after an unrequested base commit. A skipped migration runs after landing.
 */
async function freshRunWithoutBranch(
  deps: FactoryDeps,
  saved: Checkpoint | undefined,
): Promise<boolean> {
  const { root, plan } = deps
  return !(
    saved !== undefined ||
    (await branchExists(root, planBranchName(plan.slug))) ||
    (await pathPresent(integrationWorktreePath(root, plan.slug)))
  )
}

/** Reuse only a `saved` checkpoint with matching run ownership and persist the new invoking session. */
async function initializeCheckpoint(
  deps: FactoryDeps,
  saved: Checkpoint | undefined,
  planBranch: string,
  integrationWorktree: string,
): Promise<Checkpoint> {
  const { root, plan, config, invokingSessionID } = deps
  // The base is read only for a fresh checkpoint; a resume keeps its pinned base.
  const checkpoint: Checkpoint = saved ?? {
    slug: plan.slug,
    planDir: plan.relPath,
    baseBranch: config.baseBranch,
    base: await branchHead(root, config.baseBranch),
    phase: "registered",
    planBranch,
    integrationWorktree,
    startedAt: Date.now(),
    updatedAt: Date.now(),
    [INVOKING_SESSION_ID_KEY]: invokingSessionID,
    tasks: {},
  }
  if (
    checkpoint.planDir !== plan.relPath ||
    checkpoint.baseBranch !== config.baseBranch ||
    checkpoint.planBranch !== planBranch ||
    checkpoint.integrationWorktree !== integrationWorktree
  ) {
    throw new Error("refused: checkpoint does not match this plan and factory configuration")
  }
  checkpoint.invokingSessionID = invokingSessionID
  checkpoint.stopReason = undefined
  checkpoint.failureReason = undefined
  // A fresh invocation gets a fresh no-progress and session-recovery budget,
  // while cumulative rounds still count toward the integration ceiling. A
  // failed run resumes only after a repair, so it starts a fresh campaign: its
  // round ceiling and amendment escalations restart, while the reviewed head
  // and open findings still let the next review close incrementally.
  if (checkpoint.integration) {
    checkpoint.integration.stalled = 0
    checkpoint.integration.sessionRecoveries = 0
    checkpoint.integration.reviewRecoveries = 0
    if (checkpoint.phase === "failed") {
      checkpoint.integration.rounds = 0
      checkpoint.integration.amendmentAttempts = 0
    }
  }
  checkpoint.phase = "running"
  await saveCheckpoint(root, checkpoint)
  return checkpoint
}

export { freshRunWithoutBranch, initializeCheckpoint }

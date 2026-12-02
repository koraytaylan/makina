/** The read-only continuation proof that a repaired saved run is ready to resume. */
import { loadCheckpoint } from "./checkpoint.ts"
import { acquireLock } from "./checkpointLock.ts"
import type { Checkpoint } from "./checkpointTypes.ts"
import { loadFactoryConfig } from "./config.ts"
import { currentBranch, revParse } from "./gitRepository.ts"
import { statusClean } from "./gitStatus.ts"
import { planDirectoryPattern } from "./patterns.ts"
import { loadPlan } from "./plan.ts"
import { planDirPath } from "./planPaths.ts"
import { approvedPlanRef, planRecordIntegrityIssues } from "./planRecord.ts"
import { assertNoGitOperation, checkoutsCurrent, recoverablePhase } from "./recoverOwnership.ts"
import { ownedIntegration, recoveryCheckouts } from "./recoveryCheckouts.ts"
import { inReviewRefusal } from "./runInReview.ts"

/** Read-only acceptance proof: a saved interrupted run must be ready to resume, not merely documented. */
async function verifyFactoryRunRecovery(root: string, slug: string): Promise<void> {
  if (!planDirectoryPattern.test(slug)) {
    throw new Error("refused: invalid repair target plan slug")
  }
  const checkpoint = await loadCheckpoint(root, slug)
  if (!checkpoint || checkpoint.phase === "landed") {
    return
  }
  const release = await acquireLock(root, slug)
  try {
    const locked = await loadCheckpoint(root, slug)
    if (!locked) {
      throw new Error(`Implementation state disappeared during repair for ${slug}`)
    }
    // The run may have landed while this proof waited for the lock; same rule as above.
    if (locked.phase === "landed") {
      return
    }
    await verifyContinuation(root, locked)
  } finally {
    await release()
  }
}

async function verifyContinuation(root: string, checkpoint: Checkpoint): Promise<void> {
  const { slug } = checkpoint
  if (!recoverablePhase(checkpoint)) {
    throw new Error(
      inReviewRefusal(checkpoint, "a repair") ??
        `Implementation is still active for ${slug}; stop it safely before repair`,
    )
  }
  const config = await loadFactoryConfig(root)
  const base = await revParse(root, "HEAD")
  if (
    checkpoint.base !== base ||
    checkpoint.baseBranch !== config.baseBranch ||
    (await currentBranch(root)) !== config.baseBranch
  ) {
    throw new Error(`Implementation cannot resume safely for ${slug}; repair its saved run first`)
  }
  if (!(await statusClean(root))) {
    throw new Error(
      "Implementation cannot continue with uncommitted user changes; preserve and commit them first",
    )
  }
  const plan = await loadPlan(planDirPath(root, slug))
  await assertNoGitOperation(root)
  const { checkouts, overlay } = await recoveryCheckouts(root, plan, checkpoint, {
    base,
    mode: "verify",
  })
  if (!(await checkoutsCurrent(root, checkouts, base))) {
    throw new Error(
      `Implementation cannot resume safely for ${slug}; its preserved work needs repair`,
    )
  }
  const [integration] = checkouts
  if (integration === undefined) {
    throw new Error(`Implementation for ${slug} has no integration checkout`)
  }
  // Judge the admitted integration OID, never the movable plan branch name.
  const issues = await planRecordIntegrityIssues(
    root,
    checkpoint.planDir,
    approvedPlanRef(checkpoint),
    integration.head,
  )
  if (issues.length > 0) {
    throw new Error(`Implementation records still need repair: ${issues.join("; ")}`)
  }
  // Pin the integration head and resumable interrupted edits across the whole read-only proof.
  const pinned = await ownedIntegration(root, plan, checkpoint, "verify")
  if (pinned.head !== integration.head || pinned.overlay !== overlay) {
    throw new Error("Interrupted integration edits changed during repair verification")
  }
}

export { verifyFactoryRunRecovery }

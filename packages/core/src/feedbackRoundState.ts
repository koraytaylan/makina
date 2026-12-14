/**
 * The state of a feedback round on disk: the round's record in the delivery record, the one commit
 * of the plan branch it may keep, the commits the host makes after it, and what a run that finds an
 * interrupted round does with it.
 */
import { checkoutState, forceRestore } from "./checkoutSnapshot.ts"
import { saveCheckpoint } from "./checkpoint.ts"
import type { ReviewCheckpoint } from "./deliverySettlement.ts"
import type { FactoryDeps } from "./factoryTypes.ts"
import { gitOk, shortOid } from "./git.ts"
import { isAncestor } from "./gitRepository.ts"
import { GATE_FIX_SUBJECT_LEAD, PLAN_GATE_CORRECTION_SUBJECT } from "./planCorrectionRecord.ts"
import { planRepairSubject } from "./repair.ts"
import { roleMilestone } from "./sessionActivity.ts"

/** What a run does after it found a round's record: look at the request again, gate, or deliver. */
type RoundResume =
  | { readonly kind: "look" }
  | { readonly kind: "gate"; readonly head: string }
  | { readonly kind: "deliver"; readonly head: string }

/** How the subject of the commit a round's answer is reviewed as starts; the round's name follows. */
const ANSWER_SUBJECT_LEAD = "fix: answer the review feedback of "

/**
 * Whether `subject` is one the host commits under on the plan branch during a feedback round: the
 * answer it has reviewed, the plan record repaired before the final plan gates, a gate's approved
 * fix and a plan gate correction.
 */
function isRoundSubject(slug: string, subject: string): boolean {
  return (
    subject.startsWith(ANSWER_SUBJECT_LEAD) ||
    subject.startsWith(GATE_FIX_SUBJECT_LEAD) ||
    subject === PLAN_GATE_CORRECTION_SUBJECT ||
    subject === planRepairSubject(slug)
  )
}

/**
 * The first commit after `commit` in the plan checkout that is not the host's own of a feedback
 * round: a merge, or a commit under any other subject, such as a person's. Undefined when the
 * checkout holds nothing after `commit` but one line of the round's commits.
 */
async function foreignCommit(
  checkpoint: ReviewCheckpoint,
  commit: string,
): Promise<string | undefined> {
  const listing = await gitOk(checkpoint.integrationWorktree, [
    "log",
    "--reverse",
    "--format=%H %P%x00%s",
    `${commit}..HEAD`,
  ])
  const foreign = listing
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const [ids = "", subject = ""] = line.split("\0")
      const [oid, ...parents] = ids.split(" ")
      return { oid, parents, subject }
    })
    .find(
      ({ parents, subject }) => parents.length !== 1 || !isRoundSubject(checkpoint.slug, subject),
    )
  return foreign?.oid
}

/**
 * Return the plan checkout to `commit` on the plan branch, discarding the round's own commits after
 * it and every uncommitted edit.
 * @throws {Error} A refusal when the checkout is not on the plan branch, does not descend from
 *   `commit`, or holds a commit after it that the host did not make in a round, such as a person's:
 *   the plan branch then holds work the round did not make, and nothing is changed.
 */
async function returnPlanCheckout(checkpoint: ReviewCheckpoint, commit: string): Promise<void> {
  const { integrationWorktree, planBranch } = checkpoint
  const state = await checkoutState(integrationWorktree)
  if (state.head === commit && state.clean && state.branch === planBranch) {
    return
  }
  if (state.branch !== planBranch || !(await isAncestor(integrationWorktree, commit, "HEAD"))) {
    throw new Error(
      `refused: the plan checkout ${integrationWorktree} is not on ${planBranch} at or after ${shortOid(commit)}, so it holds work the feedback round did not make; nothing was changed`,
    )
  }
  const foreign = await foreignCommit(checkpoint, commit)
  if (foreign !== undefined) {
    throw new Error(
      `refused: ${planBranch} holds the commit ${shortOid(foreign)} after ${shortOid(commit)}, which the host did not make in a feedback round, so the host discards nothing there; nothing was changed. Keep what you need from ${planBranch}, return it to ${commit} (in ${integrationWorktree}: git reset --hard ${commit}, then git clean -fd), then run the plan again`,
    )
  }
  await forceRestore(integrationWorktree, planBranch, commit)
  const restored = await checkoutState(integrationWorktree)
  if (!(restored.head === commit && restored.clean)) {
    throw new Error(
      `the plan checkout ${integrationWorktree} could not be returned to ${shortOid(commit)}`,
    )
  }
}

/** Save the run back in review with no round under way: the next look finds the same feedback. */
async function restReview(deps: FactoryDeps, checkpoint: ReviewCheckpoint): Promise<void> {
  checkpoint.delivery.round = undefined
  checkpoint.delivery.feedbackStopped = undefined
  checkpoint.phase = "review"
  checkpoint.stopReason = undefined
  await saveCheckpoint(deps.root, checkpoint)
}

/**
 * Settle the record of a round a stop or a crash interrupted, before anything else the run does:
 * the plan branch goes back to the round's kept commit, so no unreviewed or ungated work survives.
 * A kept commit the gates passed on is delivered; an accepted one is gated first; a round that kept
 * nothing is forgotten, uncounted, and the request is looked at again.
 * @throws {Error} When the plan checkout cannot be returned to the kept commit.
 */
async function resumeInterruptedRound(
  deps: FactoryDeps,
  checkpoint: ReviewCheckpoint,
): Promise<RoundResume> {
  const { round } = checkpoint.delivery
  if (round === undefined) {
    return { kind: "look" }
  }
  await returnPlanCheckout(checkpoint, round.kept)
  if (round.gated) {
    return { kind: "deliver", head: round.kept }
  }
  if (round.kept !== checkpoint.delivery.head) {
    return { kind: "gate", head: round.kept }
  }
  await restReview(deps, checkpoint)
  await roleMilestone(
    deps.api,
    deps.invokingSessionID,
    `Plan ${deps.plan.slug}: an interrupted feedback round had kept nothing; it is discarded uncounted and the request is looked at again.`,
    { stage: "review" },
  )
  return { kind: "look" }
}

/**
 * Discard the round a stop interrupted before its push: the plan checkout returns to the delivered
 * head, the round is not counted, the cursor does not move, and the run rests in review so the next
 * look finds the same feedback.
 */
async function discardStoppedRound(deps: FactoryDeps, checkpoint: ReviewCheckpoint): Promise<void> {
  await returnPlanCheckout(checkpoint, checkpoint.delivery.head)
  await restReview(deps, checkpoint)
}

export type { RoundResume }
export { ANSWER_SUBJECT_LEAD, discardStoppedRound, restReview, resumeInterruptedRound }

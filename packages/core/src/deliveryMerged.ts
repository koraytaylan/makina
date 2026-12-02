/**
 * The settlement of a delivered request that merged: the local base follows the remote base, the run
 * is saved landed, and the plan's local branch and checkouts are removed as a local landing removes them.
 */
import { type BaseFollow, followRemoteBase } from "./baseFollow.ts"
import { factoryStateSlugs, saveCheckpoint } from "./checkpoint.ts"
import { runIsStoppable } from "./checkpointLock.ts"
import { countOf } from "./countText.ts"
import {
  type ReviewCheckpoint,
  requestName,
  type Settlement,
  staysInReview,
  stoppedSettlement,
  underRunLock,
} from "./deliverySettlement.ts"
import { errorMessage, refusalOf } from "./errorMessage.ts"
import { cleanUpLandedPlan } from "./factoryLanding.ts"
import { migrateLocalSettings } from "./factoryLocalSettings.ts"
import { runStopRequested } from "./factoryStop.ts"
import { shortOid } from "./git.ts"
import { BRANCH_REF_PREFIX, fetchRemoteCommit } from "./gitRemote.ts"
import { isAncestor, resolveRevision, revParse } from "./gitRepository.ts"
import { implementInvocation } from "./permissions.ts"
import { findSequentially } from "./sequential.ts"
import { roleMilestone } from "./sessionActivity.ts"

/** Whether `commit` is a commit present in the repository at `root`. */
async function commitPresent(root: string, commit: string): Promise<boolean> {
  return (await resolveRevision(root, `${commit}^{commit}`)) === commit
}

/** Show one step of the settlement in the invoking conversation, awaited so it precedes the step. */
function announce(settlement: Settlement, text: string): Promise<void> {
  const { deps } = settlement
  return roleMilestone(deps.api, deps.invokingSessionID, text, { stage: "landing" })
}

/** The remote the delivery settings name, which reports name instead of its URL. */
function remoteName(settlement: Settlement): string {
  return settlement.deps.config.delivery?.remote ?? ""
}

/**
 * The head the request merged, in the object store: the one makina pushed when the forge still
 * reports it and the repository holds it, else the forge's own ref for the request's head, fetched
 * and required to be the head the forge reports.
 * @throws {Error} When the fetch fails or the ref names another commit.
 */
async function mergedHead(
  settlement: Settlement,
  delivery: ReviewCheckpoint["delivery"],
): Promise<string> {
  const { deps, service, request } = settlement
  if (request.head === delivery.head && (await commitPresent(deps.root, request.head))) {
    return request.head
  }
  const ref = service.forge.headRef(delivery.number)
  const fetched = await fetchRemoteCommit(deps.root, service.fetchUrl, ref, deps.signal)
  if (fetched !== request.head) {
    throw new Error(
      `${ref} on the remote ${remoteName(settlement)} names ${shortOid(fetched)}, not the head ${shortOid(request.head)} the ${requestName(delivery)} reports`,
    )
  }
  return fetched
}

/** The refusal of a merge commit the fetched remote base does not hold, or undefined. */
async function unheldMergeRefusal(
  settlement: Settlement,
  delivery: ReviewCheckpoint["delivery"],
  remoteBase: string,
): Promise<string | undefined> {
  const { deps, request } = settlement
  const { merged } = request
  if (merged === undefined) {
    return undefined
  }
  if (
    (await commitPresent(deps.root, merged)) &&
    (await isAncestor(deps.root, merged, remoteBase))
  ) {
    return undefined
  }
  const base = deps.config.baseBranch
  return refusalOf(
    `the ${requestName(delivery)} was merged as ${shortOid(merged)}, which ${base} on the remote ${remoteName(settlement)} does not hold: it was merged into another branch, or the remote has not caught up; nothing changed, and ${staysInReview(deps.plan.slug)}`,
  )
}

/**
 * The refusal naming another plan whose run, automatic repair or start is live (or cannot be told
 * not to be): it pinned the base when it started, and moving the base would strand it.
 */
async function liveRunRefusal(settlement: Settlement): Promise<string | undefined> {
  const { root, plan, config, toolCalling } = settlement.deps
  const others = (await factoryStateSlugs(root)).filter((slug) => slug !== plan.slug)
  const live = await findSequentially(others, async (slug) => {
    if (await runIsStoppable(root, slug)) {
      return slug
    }
  })
  if (live === undefined) {
    return undefined
  }
  return refusalOf(
    `plan ${live} has a live run, which pinned ${config.baseBranch} when it started; plan ${plan.slug} lands once that run has ended, when ${implementInvocation(toolCalling, plan.slug)} looks again; nothing changed, and ${staysInReview(plan.slug)}`,
  )
}

/** How the base followed the remote, as the report's closing parenthesis says it. */
function followNote(follow: Exclude<BaseFollow, { kind: "refused" }>): string {
  if (follow.kind === "current") {
    return "already held the merge"
  }
  if (follow.kind === "forwarded") {
    return "fast-forwarded"
  }
  let verb = "were"
  if (follow.proven === 1) {
    verb = "was"
  }
  return `moved to the remote base: its ${countOf(follow.proven, "local commit")} ${verb} part of the merged request`
}

/**
 * Save the landed phase, then clean up as a local landing does. Nothing here throws: the base
 * already holds the merge, so a later failure is logged and never reported as a failed or stopped run.
 */
async function recordLanded(settlement: Settlement, checkpoint: ReviewCheckpoint): Promise<void> {
  const { deps } = settlement
  checkpoint.phase = "landed"
  await saveCheckpoint(deps.root, checkpoint)
  try {
    await announce(
      settlement,
      `Plan ${deps.plan.slug} landed; cleaning up its branch and worktree.`,
    )
    await cleanUpLandedPlan(deps, checkpoint.planBranch, checkpoint.integrationWorktree)
    if (!(await migrateLocalSettings(deps.root))) {
      deps.log("local settings migration deferred: the base checkout has uncommitted changes")
    }
  } catch (error) {
    deps.log(
      `cleanup after landing ${deps.plan.slug}'s merged request failed: ${errorMessage(error)}`,
    )
  }
}

/** The commits the merged settlement judges, or the refusal that leaves the run in review. */
async function mergeTarget(
  settlement: Settlement,
  delivery: ReviewCheckpoint["delivery"],
): Promise<{ remoteBase: string; head: string } | { refusal: string }> {
  const { deps, service } = settlement
  const base = deps.config.baseBranch
  await announce(
    settlement,
    `The ${requestName(delivery)} was merged; fetching ${base} from the remote ${remoteName(settlement)}.`,
  )
  const remoteBase = await fetchRemoteCommit(
    deps.root,
    service.fetchUrl,
    `${BRANCH_REF_PREFIX}${base}`,
    deps.signal,
  )
  const head = await mergedHead(settlement, delivery)
  const refusal =
    (await unheldMergeRefusal(settlement, delivery, remoteBase)) ??
    (await liveRunRefusal(settlement))
  if (refusal !== undefined) {
    return { refusal }
  }
  return { remoteBase, head }
}

/** Land a merged request under the run lock; see {@link settleMergedRequest}. */
async function landMergedRequest(
  settlement: Settlement,
  checkpoint: ReviewCheckpoint,
): Promise<string> {
  const { deps, request } = settlement
  const { root, plan, config } = deps
  const target = await mergeTarget(settlement, checkpoint.delivery)
  if ("refusal" in target) {
    return target.refusal
  }
  if (await runStopRequested(deps)) {
    return stoppedSettlement(deps, checkpoint.delivery)
  }
  await announce(
    settlement,
    `Bringing ${config.baseBranch} to the remote base ${shortOid(target.remoteBase)}.`,
  )
  const follow = await followRemoteBase(root, {
    baseBranch: config.baseBranch,
    remoteBase: target.remoteBase,
    mergedHead: target.head,
  })
  if (follow.kind === "refused") {
    return refusalOf(
      `plan ${plan.slug} cannot land yet: ${follow.reason}; ${staysInReview(plan.slug)}`,
    )
  }
  const head = await revParse(root, "HEAD")
  await recordLanded(settlement, checkpoint)
  let mergedAs = ""
  if (request.merged !== undefined) {
    mergedAs = ` as ${shortOid(request.merged)}`
  }
  return `completed: plan ${plan.slug} — ${requestName(checkpoint.delivery)} was merged${mergedAs}; ${config.baseBranch} is now at ${shortOid(head)} (${followNote(follow)})`
}

/**
 * Land a plan whose delivered request merged, under the run lock and with no admission and no role:
 * fetch the remote base by URL (and the request's head from the forge's own ref when it is not the
 * one makina pushed), refuse a merge commit the remote base lacks and any other live run, bring the
 * local base to the remote base ({@link followRemoteBase}), save the phase `landed` with the delivery
 * record kept, then clean up as a local landing does. A refusal leaves the run in review.
 * @throws {Error} A fault before the landed checkpoint, which changed nothing the run records.
 */
function settleMergedRequest(settlement: Settlement): Promise<string> {
  return underRunLock(settlement, (checkpoint) => landMergedRequest(settlement, checkpoint))
}

export { settleMergedRequest }

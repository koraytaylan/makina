/**
 * The settlement of a delivered request that merged: the local base follows the remote base, the run
 * is saved landed, and the plan's local branch and checkouts are removed as a local landing removes
 * them, except for a branch with extra commits and the checkout of a stopped feedback push.
 */
import { type BaseFollow, followRemoteBase } from "./baseFollow.ts"
import { factoryStateSlugs, saveCheckpoint } from "./checkpoint.ts"
import { runLockActivity } from "./checkpointLock.ts"
import { countOf } from "./countText.ts"
import {
  REQUEST_NOUNS,
  type ReviewCheckpoint,
  requestName,
  type Settlement,
  stoppedSettlement,
  unchangedPhase,
} from "./deliverySettlement.ts"
import { errorMessage, refusalOf, shownCause } from "./errorMessage.ts"
import { cleanUpLandedPlan } from "./factoryLanding.ts"
import { migrateLocalSettings } from "./factoryLocalSettings.ts"
import { runStopRequested } from "./factoryStop.ts"
import { gitOk, shortOid } from "./git.ts"
import { fetchRemoteCommit } from "./gitRemote.ts"
import {
  BRANCH_REF_PREFIX,
  branchExists,
  branchHead,
  isAncestor,
  resolveRevision,
  revParse,
} from "./gitRepository.ts"
import { mergeTree } from "./gitTree.ts"
import { implementInvocation } from "./permissions.ts"
import { findSequentially } from "./sequential.ts"
import { roleMilestone } from "./sessionActivity.ts"

/** Most commits of the remote base, newest first, searched for the one that took a request's changes. */
const MAX_MERGE_SEARCH_COMMITS = 200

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
  if (await commitPresent(deps.root, request.head)) {
    return request.head
  }
  let ref = ""
  let fetched: string
  try {
    ref = service.forge.headRef(delivery.number)
    fetched = await fetchRemoteCommit(deps.root, service.fetchUrl, ref, deps.signal)
  } catch (error) {
    if (request.merged !== undefined && (await commitPresent(deps.root, request.merged))) {
      return request.merged
    }
    throw error
  }
  if (fetched !== request.head) {
    throw new Error(
      `${ref} on the remote ${remoteName(settlement)} names ${shortOid(fetched)}, not the head ${shortOid(request.head)} the ${requestName(delivery)} reports`,
    )
  }
  return fetched
}

/** The commits a merged settlement judges, each in the object store. */
interface MergeCommits {
  /** The remote base branch's commit, as fetched. */
  readonly remoteBase: string
  /** The merged request's head. */
  readonly head: string
}

/**
 * Whether the fetched remote base took the changes of the merged head, for a forge that names no
 * merge commit: the head is its ancestor (a merge commit or a fast-forward), or merging the head
 * into one of the newest commits on the base's own line (its first parents) changes nothing there,
 * as holds for the commit a squash or a rebase merge left. A commit that came after the merge, a
 * revert among them, does not undo the proof, and a base given the same changes again after a
 * rewind is proven too. A base rewound past the merge is not, nor is a merge more than
 * {@link MAX_MERGE_SEARCH_COMMITS} commits back.
 */
async function holdsChanges(root: string, commits: MergeCommits): Promise<boolean> {
  const { remoteBase, head } = commits
  if (await isAncestor(root, head, remoteBase)) {
    return true
  }
  const listing = await gitOk(root, [
    "log",
    "--first-parent",
    `--max-count=${MAX_MERGE_SEARCH_COMMITS}`,
    "--format=%H %T",
    remoteBase,
    "--not",
    head,
  ])
  const holder = await findSequentially(listing.split("\n").filter(Boolean), async (line) => {
    const [commit = "", tree = ""] = line.split(" ")
    const merge = await mergeTree(root, commit, head)
    if (merge.code === 0 && merge.tree === tree) {
      return commit
    }
  })
  return holder !== undefined
}

/**
 * The refusal of a merge the fetched remote base does not hold, or undefined: the merge commit the
 * forge names must be the base's ancestor, and where it names none the base must hold the head's
 * changes ({@link holdsChanges}).
 */
async function unheldMergeRefusal(
  settlement: Settlement,
  delivery: ReviewCheckpoint["delivery"],
  commits: MergeCommits,
): Promise<string | undefined> {
  const { deps, request } = settlement
  const { merged } = request
  const base = deps.config.baseBranch
  const remote = `${base} on the remote ${remoteName(settlement)}`
  const unchanged = `nothing changed, and ${unchangedPhase(deps.plan.slug, settlement.checkpoint.phase)}`
  if (merged === undefined) {
    if (await holdsChanges(deps.root, commits)) {
      return undefined
    }
    return refusalOf(
      `the ${requestName(delivery)} was merged, but ${remote} does not hold its changes: the remote has not caught up, ${base} was rewound after the merge, or the merge lies more than ${MAX_MERGE_SEARCH_COMMITS} commits back; ${unchanged}`,
    )
  }
  if (
    (await commitPresent(deps.root, merged)) &&
    (await isAncestor(deps.root, merged, commits.remoteBase))
  ) {
    return undefined
  }
  return refusalOf(
    `the ${requestName(delivery)} was merged as ${shortOid(merged)}, which ${remote} does not hold: the remote has not caught up, or ${base} was rewound after the merge; ${unchanged}`,
  )
}

/**
 * The refusal naming another plan whose locks are unverified or whose live work could be
 * stranded by moving the base.
 */
async function liveRunRefusal(settlement: Settlement): Promise<string | undefined> {
  const { root, plan, config, toolCalling } = settlement.deps
  const others = (await factoryStateSlugs(root)).filter((slug) => slug !== plan.slug)
  const unchanged = `nothing changed, and ${unchangedPhase(plan.slug, settlement.checkpoint.phase)}`
  return findSequentially(others, async (slug) => {
    try {
      if ((await runLockActivity(root, slug)) !== undefined) {
        return refusalOf(
          `plan ${slug} has a live run, which pinned ${config.baseBranch} when it started; plan ${plan.slug} lands once that run has ended, when ${implementInvocation(toolCalling, plan.slug)} looks again; ${unchanged}`,
        )
      }
    } catch (error) {
      return refusalOf(
        `plan ${slug}'s locks could not be verified (${shownCause(error)}); ${unchanged}`,
      )
    }
  })
}

/** The verb a report says of `count` commits. */
function wasOrWere(count: number): string {
  if (count === 1) {
    return "was"
  }
  return "were"
}

/** How the base followed the remote, as the report's closing parenthesis says it. */
function followNote(follow: Exclude<BaseFollow, { kind: "refused" }>): string {
  if (follow.kind === "current") {
    return "already held the merge"
  }
  if (follow.kind === "forwarded") {
    return "fast-forwarded"
  }
  return `moved to the remote base: its ${countOf(follow.proven, "local commit")} ${wasOrWere(follow.proven)} part of the merged request`
}

/**
 * How many commits the plan branch holds that none of `held` does, the merged head and the base as
 * it is now: work added after the delivery, which the merged request never got and which is on that
 * branch alone. Zero for a branch that is gone.
 * @throws {Error} When Git cannot count them.
 */
async function commitsPastMerge(
  root: string,
  planBranch: string,
  held: readonly string[],
): Promise<number> {
  if (!(await branchExists(root, planBranch))) {
    return 0
  }
  const ref = `${BRANCH_REF_PREFIX}${planBranch}`
  const count = Number(await gitOk(root, ["rev-list", "--count", ref, "--not", ...held]))
  if (!Number.isSafeInteger(count)) {
    throw new Error(`git rev-list did not count the commits of ${planBranch}`)
  }
  return count
}

/** What the report says of a plan branch kept for `past` commits; nothing of a branch that was deleted. */
function keptBranchNote(checkpoint: ReviewCheckpoint, past: number): string {
  if (past === 0) {
    return ""
  }
  const noun = REQUEST_NOUNS[checkpoint.delivery.forge]
  return `; ${checkpoint.planBranch} is kept, because ${countOf(past, "commit")} on it ${wasOrWere(past)} not part of the merged ${noun}`
}

/**
 * Save the landed phase, then clean up as a local landing does, except that a plan branch holding
 * commits none of `held` does ({@link commitsPastMerge}) is never deleted: the merge is a fact and
 * lands the plan, and what the request never got stays on that branch. Resolves with how many such
 * commits the kept branch holds. A stopped push keeps the entire checkout for the person and
 * spends its round without claiming the feedback was answered. The base already
 * holds the merge, so a later failure is logged and never reported as a failed or stopped run, and a
 * count Git cannot give deletes nothing.
 */
async function recordLanded(
  settlement: Settlement,
  checkpoint: ReviewCheckpoint,
  held: readonly string[],
): Promise<number> {
  const { deps } = settlement
  const { planBranch, integrationWorktree } = checkpoint
  const keepCheckout = checkpoint.delivery.round?.gated === true
  if (keepCheckout) {
    checkpoint.delivery.rounds += 1
    checkpoint.delivery.round = undefined
    checkpoint.delivery.feedbackStopped = undefined
    checkpoint.stopReason = undefined
  }
  checkpoint.phase = "landed"
  await saveCheckpoint(deps.root, checkpoint)
  let past = 0
  try {
    past = await commitsPastMerge(deps.root, planBranch, held)
    if (!keepCheckout) {
      let cleaning = "cleaning up its branch and worktree"
      if (past > 0) {
        cleaning = `removing its worktree and keeping ${planBranch}`
      }
      await announce(settlement, `Plan ${deps.plan.slug} landed; ${cleaning}.`)
      await cleanUpLandedPlan(deps, planBranch, integrationWorktree, past > 0)
    }
    if (!(await migrateLocalSettings(deps.root))) {
      deps.log("local settings migration deferred: the base checkout has uncommitted changes")
    }
  } catch (error) {
    deps.log(
      `cleanup after landing ${deps.plan.slug}'s merged request failed: ${errorMessage(error)}`,
    )
  }
  return past
}

/** The commits the merged settlement judges, or the refusal that leaves the run in review. */
async function mergeTarget(
  settlement: Settlement,
  delivery: ReviewCheckpoint["delivery"],
): Promise<MergeCommits | { refusal: string }> {
  const { deps, service, request } = settlement
  const base = deps.config.baseBranch
  if (request.target !== base) {
    return {
      refusal: refusalOf(
        `the ${requestName(delivery)} was merged into ${request.target}, not into ${base}, the base branch of the settings; nothing changed, and ${unchangedPhase(deps.plan.slug, settlement.checkpoint.phase)}`,
      ),
    }
  }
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
  const commits = { remoteBase, head: await mergedHead(settlement, delivery) }
  const refusal =
    (await unheldMergeRefusal(settlement, delivery, commits)) ?? (await liveRunRefusal(settlement))
  if (refusal !== undefined) {
    return { refusal }
  }
  return commits
}

/** Verify the saved answer remains reachable before a named start retires its round. */
async function savedAnswerNote(
  settlement: Settlement,
  checkpoint: ReviewCheckpoint,
  head: string,
): Promise<string> {
  const { round } = checkpoint.delivery
  if (!round?.gated) {
    return ""
  }
  const { root } = settlement.deps
  const { planBranch } = checkpoint
  const tip = await branchHead(root, planBranch)
  if (!(await isAncestor(root, round.kept, tip))) {
    throw new Error(
      `${planBranch} does not hold the saved feedback answer ${shortOid(round.kept)}. Restore it on that branch before continuing`,
    )
  }
  const kept = `feedback answer ${shortOid(round.kept)}. The answer stays on ${planBranch} with its checkout`
  if (head !== settlement.request.head) {
    return `; could not verify whether the request included ${kept}`
  }
  if (await isAncestor(root, round.kept, head)) {
    return `; the request already included ${kept}`
  }
  return `; the merged request did not include ${kept}`
}

/**
 * Land a plan whose delivered request merged, under the run lock its caller holds and with no
 * admission and no role: refuse a request merged into another branch than the base, fetch the remote
 * base by URL (and the request's head from the forge's own ref when it is not the one makina
 * pushed), refuse a merge the remote base does not hold and any other live run, bring the local base
 * to the remote base ({@link followRemoteBase}), save the phase `landed` with the delivery record
 * kept, then clean up as a local landing does, keeping a plan branch that holds commits the merged
 * request never got, which the report then counts. A refusal preserves the run's phase.
 * @throws {Error} A fault before the landed checkpoint, which changed nothing the run records.
 */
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
  const answer = await savedAnswerNote(settlement, checkpoint, target.head)
  await announce(
    settlement,
    `Bringing ${config.baseBranch} to the remote base ${shortOid(target.remoteBase)}.`,
  )
  if (await runStopRequested(deps)) {
    return stoppedSettlement(deps, checkpoint.delivery, checkpoint.phase)
  }
  const follow = await followRemoteBase(root, {
    baseBranch: config.baseBranch,
    remoteBase: target.remoteBase,
    mergedHead: target.head,
  })
  if (follow.kind === "refused") {
    return refusalOf(
      `plan ${plan.slug} cannot land yet: ${follow.reason}; ${unchangedPhase(plan.slug, checkpoint.phase)}`,
    )
  }
  const head = await revParse(root, "HEAD")
  const past = await recordLanded(settlement, checkpoint, [target.head, head])
  let mergedAs = ""
  if (request.merged !== undefined) {
    mergedAs = ` as ${shortOid(request.merged)}`
  }
  return `completed: plan ${plan.slug} — ${requestName(checkpoint.delivery)} was merged${mergedAs}; ${config.baseBranch} is now at ${shortOid(head)} (${followNote(follow)})${keptBranchNote(checkpoint, past)}${answer}`
}

export { landMergedRequest, MAX_MERGE_SEARCH_COMMITS }

/**
 * The task review's round: the bounded scopes a large change is judged in, the fresh read-only
 * reviewer each scope gets, and the packets they judge.
 */
import type { CheckoutState } from "./checkoutSnapshot.ts"
import { saveCheckpoint } from "./checkpoint.ts"
import { PARENT_ID_KEY } from "./externalKeys.ts"
import { resolvedRoleModel } from "./factoryContext.ts"
import { finishAfterTurn, settled, spawnTrackedSession } from "./factoryRoleSessions.ts"
import { reviewerRules } from "./factoryRoles.ts"
import type { TaskRunContext } from "./factoryTypes.ts"
import { diffOmittingLockfiles } from "./gitMerge.ts"
import { taskChecks } from "./planChecks.ts"
import { taskReviewPacket, taskScopePacket } from "./promptsIntegration.ts"
import { forEachSequentially } from "./sequential.ts"
import {
  aggregateScopeFindings,
  CROSS_CUTTING_SCOPE_ID,
  scopeDescription,
  type TaskReviewScope,
  taskReviewScopes,
} from "./taskReviewScopes.ts"
import {
  assertReadOnlyReview,
  reviewDeliveryFailure,
  taskReviewVerdict,
} from "./taskReviewVerdict.ts"
import type { Finding, Verdict } from "./types.ts"

const _READ_ONLY_REVIEW_CHANGED =
  "Read-only task reviewer changed the checkout; review and prior proofs are invalid"

/**
 * The bounded scopes a task's changed content is judged in, or none when the whole change fits
 * one reviewer.
 */
async function reviewScopes(
  context: TaskRunContext,
  review: { base: string; head: string },
): Promise<TaskReviewScope[]> {
  const { deps, worktree } = context
  const diff = await diffOmittingLockfiles(worktree, review.base, review.head, {
    omittedPaths: [deps.plan.relPath],
    unified: 0,
  })
  const scopes = taskReviewScopes(diff)
  // One scope covers the whole change: the reviewer judges it as one unit, as before.
  if (scopes.length <= 1) {
    return []
  }
  deps.log(
    `task ${context.task.id}: review split into ${scopes.length} bounded scopes and one cross-cutting scope`,
  )
  return scopes
}

/** The scope that judges what spans the bounded scopes. */
function crossCuttingScope(): TaskReviewScope {
  return {
    id: CROSS_CUTTING_SCOPE_ID,
    ranges: [],
    material: [],
    crossCutting: true,
  }
}

/**
 * One reviewer's judgement of one scope: its verdict, or nothing when the scope's review did not
 * deliver. A scoped verdict that does not name its scope never counts as that scope's coverage.
 */
async function judgeReviewScope(
  context: TaskRunContext,
  pinned: CheckoutState,
  packet: string,
  scopeId: string | undefined,
): Promise<{ verdict: Verdict | null } | null> {
  const { deps, task, worktree, checkpoint, tstate } = context
  const { config, invokingSessionID, plan, root } = deps
  const reviewerSessionId = await spawnTrackedSession(deps, {
    [PARENT_ID_KEY]: invokingSessionID,
    title: `Reviewer: ${task.file}`,
    directory: worktree,
    permissions: reviewerRules(plan),
    verification: taskChecks(task, config),
    model: resolvedRoleModel(config, "reviewer"),
  })
  // A failed save is the turn's terminal error, so the spawned reviewer is still finished.
  const turn = await settled(
    (async () => {
      tstate.reviewerSessionID = reviewerSessionId
      await saveCheckpoint(root, checkpoint)
      await assertReadOnlyReview(worktree, pinned)
      return taskReviewVerdict(context, reviewerSessionId, packet, scopeId)
    })(),
  )
  try {
    // An unconfirmed finish stays terminal and still names the review turn's own failure.
    await finishAfterTurn(deps, invokingSessionID, reviewerSessionId, turn)
  } finally {
    // A read-only violation overrides every turn and cleanup outcome.
    await assertReadOnlyReview(worktree, pinned)
  }
  if ("error" in turn) {
    reviewDeliveryFailure(turn.error)
  }
  const verdict = turn.value
  if (verdict === null) {
    return null
  }
  return { verdict }
}

/**
 * The round's verdict: the whole diff judged as one unit when it fits a reviewer, otherwise every
 * bounded scope judged by its own reviewer. A scope that did not deliver leaves its range
 * unreviewed, so the round establishes no coverage and returns no verdict.
 */
async function judgeReviewRound(
  input: ReviewRoundInput,
  scopes: TaskReviewScope[],
): Promise<Verdict | null> {
  const { context, pinned, diff, instructions, ledger, provenance } = input
  if (scopes.length === 0) {
    const packet = `${taskReviewPacket(reviewPacketInput(context, { diff, instructions, ledger }))}\n\n${provenance}`
    const judged = await judgeReviewScope(context, pinned, packet, undefined)
    if (!judged?.verdict) {
      return null
    }
    return judged.verdict
  }
  const findings: Finding[] = []
  const resolved: string[] = []
  let covered = true
  await forEachSequentially([...scopes, crossCuttingScope()], async (scope) => {
    if (!covered) {
      return
    }
    const packet = `${taskScopePacket(reviewPacketInput(context, { diff, instructions, ledger }), scopeInput(scope))}\n\n${provenance}`
    const judged = await judgeReviewScope(context, pinned, packet, scope.id)
    if (!judged) {
      covered = false
      return
    }
    findings.push(...(judged.verdict?.findings ?? []))
    resolved.push(...(judged.verdict?.resolved ?? []))
  })
  if (!covered) {
    return null
  }
  let decision: "ACCEPT" | "REJECT" = "ACCEPT"
  if (findings.length > 0) {
    decision = "REJECT"
  }
  return {
    verdict: decision,
    findings: aggregateScopeFindings([findings]),
    ...(resolved.length > 0 && { resolved }),
  }
}

/** What one review round judges: the snapshot, its scopes and the material every scope sees. */
interface ReviewRoundInput {
  context: TaskRunContext
  pinned: CheckoutState
  /** The whole diff under review. */
  diff: string
  instructions: string
  /** The ledger of the classes still open, when the task has one. */
  ledger?: string
  /** The host's provenance of the reviewed snapshot. */
  provenance: string
}

/** What a task review packet carries besides the brief. */
type TaskReviewPacketInput = Parameters<typeof taskReviewPacket>[0]

/** What one bounded scope's packet carries. */
type ReviewScopeInput = Parameters<typeof taskScopePacket>[1]

/** The brief's own inputs for one review packet, with the host's evidence and instructions. */
function reviewPacketInput(
  context: TaskRunContext,
  input: { diff: string; instructions: string; ledger?: string },
): TaskReviewPacketInput {
  const { deps, task } = context
  return {
    plan: deps.plan,
    task,
    diff: input.diff,
    instructions: context.instructions,
    root: context.worktree,
    toolCalling: deps.toolCalling,
    evidence:
      context.gatesOutput ||
      "No host task gate evidence is available; request approved lightweight checks and reject any unproved executable Done when.",
    ...(context.contractDrift && { drift: context.contractDrift }),
    ...(input.ledger !== undefined && { ledger: input.ledger }),
    orchestratorInstructions: input.instructions,
    drivesStages: deps.drivesStages === true,
  }
}

/** The scope's own inputs for one review packet. */
function scopeInput(scope: TaskReviewScope): ReviewScopeInput {
  return {
    id: scope.id,
    description: scopeDescription(scope),
    material: scope.material.join("\n"),
    ...(scope.crossCutting === true && { crossCutting: true }),
  }
}

export { crossCuttingScope, judgeReviewRound, judgeReviewScope, reviewScopes }

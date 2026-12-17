/**
 * The task review's round: the bounded scopes a large change is judged in, the fresh read-only
 * reviewer each scope gets, and the packets they judge.
 */

import type { CheckoutState } from "./checkoutSnapshot.ts"
import { saveCheckpoint } from "./checkpoint.ts"
import type { ReviewRoundVerdicts } from "./checkpointTypes.ts"
import { errorMessage } from "./errorMessage.ts"
import { PARENT_ID_KEY } from "./externalKeys.ts"
import { resolvedRoleModel } from "./factoryContext.ts"
import { finishAfterTurn, settled, spawnTrackedSession } from "./factoryRoleSessions.ts"
import { reviewerRules } from "./factoryRoles.ts"
import type { TaskRunContext } from "./factoryTypes.ts"
import { gateExecutionIdentity } from "./gateFingerprint.ts"
import { diffOmittingLockfiles } from "./gitMerge.ts"
import { revParse } from "./gitRepository.ts"
import { reloadSafeRegistry } from "./hostRegistry.ts"
import { ignoreRejection, noop } from "./noop.ts"
import { taskChecks } from "./planChecks.ts"
import { PlanningPool } from "./planningPool.ts"
import { approvedPlanRef } from "./planRecord.ts"
import { taskReviewPacket, taskScopePacket } from "./promptsIntegration.ts"
import { changesByScope } from "./reviewChangedLines.ts"
import { mapBounded, REPEAT, repeatSequentially } from "./sequential.ts"
import { roleMilestone } from "./sessionActivity.ts"
import { sha256Hex } from "./sha256.ts"
import { leftCheckoutRefusal, markCheckoutLeft } from "./taskCheckoutLeft.ts"
import { type LedgerChanges, type OpenLedger, reviewLedgerSection } from "./taskReviewLedger.ts"
import {
  aggregateScopeFindings,
  CROSS_CUTTING_SCOPE_ID,
  type ScopeReceipt,
  scopeDescription,
  scopeMaterial,
  scopeReceipt,
  scopeReceiptInstruction,
  type TaskReviewScope,
  taskReviewScopes,
} from "./taskReviewScopes.ts"
import {
  assertReadOnlyReview,
  reviewDeliveryFailure,
  taskReviewVerdict,
} from "./taskReviewVerdict.ts"
import { announceTaskStep, runCardAgentSink } from "./taskStages.ts"
import type { Finding, Verdict } from "./types.ts"

/**
 * Scope reviewers in flight at once in the whole process. A round's scopes are independent
 * read-only judgements of one pinned snapshot, so they run together; the bound keeps the rounds of
 * parallel tasks from taking every agent the host runs.
 */
const REVIEWER_SLOTS = 8

/** The registry key the process-wide reviewer slot pool lives under. */
const REVIEWER_SLOTS_REGISTRY = "factoryReviewerSlots"

/** The process-wide pool of scope reviewer slots, shared by every round of every run. */
function reviewerSlots(): PlanningPool {
  return reloadSafeRegistry(REVIEWER_SLOTS_REGISTRY, () => new PlanningPool(REVIEWER_SLOTS))
}

/**
 * How many fresh reviewers one scope gets before its range counts as unreviewed. A reviewer that
 * delivers no verdict says nothing about the range, so a second fresh reviewer judges the same
 * scope before the range is left unreviewed; the range is never judged by the same reviewer twice.
 */
const MAX_SCOPE_DELIVERY_ATTEMPTS = 2

/** The name of a change judged as one unit, in the host's evidence and as the key of its saved verdict. */
const WHOLE_CHANGE = "the whole change"

/** The scope one reviewer judges, with the receipt its reply must satisfy. */
interface ScopeReview {
  /** Whether the reply names the scope it judged. */
  receipt: ScopeReceipt
  /** The instruction the scope's packet carries about naming the scope. */
  instruction: string
}

/** One scope's review: the snapshot it is judged against, its packet and its receipt. */
interface ScopeReviewRequest {
  context: TaskRunContext
  /** The pinned snapshot every reviewer of the round judges. */
  pinned: CheckoutState
  /** The packet the reviewer reads. */
  packet: string
  /** The scope's receipt, or none when the review judged the whole change. */
  scope?: ScopeReview
  /** The scope's name in the host's evidence. */
  label: string
  /** Which scope of the round the reviewer's card row says it judges; none for the whole change. */
  note?: string
  /** Item-scoped signal so cancellation of a bounded round aborts this reviewer cleanly. */
  signal?: AbortSignal
  /** Serialized checkpoint save shared across concurrent scopes in one round. */
  persist?: () => Promise<void>
}

/** The receipt a scope's reviewer must satisfy, and the instruction its packet carries about it. */
function scopeReview(scope: TaskReviewScope, rangeScopeIds: readonly string[]): ScopeReview {
  return {
    receipt: scopeReceipt(scope, rangeScopeIds),
    instruction: scopeReceiptInstruction(scope.id, scope.crossCutting),
  }
}

/** The note of a scope's reviewer: its place in the round, and that it is the cross-cutting scope. */
function scopeNote(scope: TaskReviewScope, index: number, count: number): string {
  const place = `scope ${index + 1} of ${count}`
  if (scope.crossCutting === true) {
    return `${place} · cross-cutting`
  }
  return place
}

/** The note of one reviewer: its scope's, and that a fresh reviewer replaced one that delivered no verdict. */
function reviewerNote(note: string | undefined, attempt: number): string | undefined {
  if (attempt === 0) {
    return note
  }
  return [note, `fresh reviewer ${attempt + 1}/${MAX_SCOPE_DELIVERY_ATTEMPTS}`]
    .filter((part) => part !== undefined)
    .join(" · ")
}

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
 * A reviewer whose stop the host could not confirm may still be writing in the checkout it judged,
 * so a restore that verifies now proves nothing about later state: the checkout is marked as left,
 * with that session, and no failure or stop record is committed in it.
 * @throws {Error} Always: the refusal of the marked checkout, with the finish's failure as its cause.
 */
async function markUnconfirmedReviewer(
  context: TaskRunContext,
  pinned: CheckoutState,
  failure: { sessionId: string; cause: unknown },
): Promise<never> {
  const { sessionId, cause } = failure
  const { deps, checkpoint, tstate, worktree, taskBranch } = context
  const left = await markCheckoutLeft(
    { root: deps.root, checkpoint, tstate },
    {
      head: pinned.head,
      reason: `the read-only task reviewer session ${sessionId} could not be confirmed stopped (${errorMessage(cause)})`,
      session: sessionId,
    },
  )
  throw new Error(leftCheckoutRefusal({ path: worktree, branch: taskBranch }, left), { cause })
}

/**
 * One reviewer's judgement of one scope: its verdict, or nothing when the scope's review did not
 * deliver. A scoped verdict that does not name its scope never counts as that scope's coverage.
 */
async function judgeReviewScope(
  request: ScopeReviewRequest,
  attempt: number,
): Promise<Verdict | null> {
  const { context, pinned, packet, scope } = request
  const { deps, task, worktree, checkpoint, tstate } = context
  const { config, invokingSessionID, plan, root } = deps
  const turnSignal = request.signal ?? deps.taskSignal
  const reviewerSessionId = await spawnTrackedSession(
    deps,
    {
      [PARENT_ID_KEY]: invokingSessionID,
      title: `Reviewer: ${task.file}`,
      directory: worktree,
      permissions: reviewerRules(plan),
      verification: taskChecks(task, config),
      model: resolvedRoleModel(config, "reviewer"),
      // The signal the reviewer's turn is bound to, so a stop ends the spawn before the host creates a session.
      signal: turnSignal,
    },
    { role: "reviewer", note: reviewerNote(request.note, attempt), sink: runCardAgentSink(deps) },
  )
  const saveRoundCheckpoint = ((): (() => Promise<void>) => {
    let chain = Promise.resolve()
    return () => {
      const next = chain.then(() => saveCheckpoint(root, checkpoint))
      chain = next.catch(noop)
      return next
    }
  })()
  // A failed save is the turn's terminal error, so the spawned reviewer is still finished.
  const verdictScope = scope && { ...scope, signal: turnSignal }
  const turn = await settled(
    (async () => {
      if (scope === undefined) {
        tstate.reviewerSessionID = reviewerSessionId
        await (request.persist ?? saveRoundCheckpoint)()
      }
      await assertReadOnlyReview(context, pinned)
      return taskReviewVerdict(context, reviewerSessionId, packet, verdictScope)
    })(),
  )
  try {
    // An unconfirmed finish stays terminal and still names the review turn's own failure.
    await finishAfterTurn(deps, invokingSessionID, reviewerSessionId, turn).catch(
      (error: unknown) =>
        markUnconfirmedReviewer(context, pinned, { sessionId: reviewerSessionId, cause: error }),
    )
  } finally {
    // A read-only violation overrides every turn and cleanup outcome.
    await assertReadOnlyReview(context, pinned)
  }
  if ("error" in turn) {
    reviewDeliveryFailure(turn.error)
  }
  return turn.value
}

/**
 * One scope's verdict, from a fresh reviewer. A reviewer that delivers no verdict leaves the
 * range unreviewed, so a second fresh reviewer judges the same scope before the round gives up
 * on it.
 */
function judgeScope(request: ScopeReviewRequest): Promise<Verdict | null> {
  return repeatSequentially(async (attempt) => {
    const verdict = await judgeReviewScope(request, attempt)
    if (verdict !== null) {
      return verdict
    }
    if (attempt + 1 >= MAX_SCOPE_DELIVERY_ATTEMPTS) {
      return null
    }
    const { deps } = request.context
    deps.log(
      `task ${request.context.task.id}: review of ${request.label} delivered no valid verdict; a fresh reviewer judges the same scope (attempt ${attempt + 2}/${MAX_SCOPE_DELIVERY_ATTEMPTS})`,
    )
    ignoreRejection(
      roleMilestone(
        deps.api,
        deps.invokingSessionID,
        `Task ${request.context.task.id}: review of ${request.label} delivered no verdict; a fresh reviewer judges it (attempt ${attempt + 2}/${MAX_SCOPE_DELIVERY_ATTEMPTS}).`,
        { stage: "review" },
      ),
    )
    return REPEAT
  })
}

/** What one review round judged: the scopes that delivered, what they said and found, and what they missed. */
interface TaskReviewRound {
  /** The findings the delivered scopes reported, as one list of defect classes. */
  findings: Finding[]
  /** The ledger entries the delivered scopes closed. */
  resolved: string[]
  /** The delivered scopes whose verdict was REJECT, whether or not they named a finding. */
  rejected: string[]
  /** The scopes that delivered no verdict; their ranges stay unreviewed. */
  uncovered: string[]
}

/**
 * The round's judgement: the whole diff judged as one unit when it fits a reviewer, otherwise
 * every bounded scope judged by its own reviewer, the scopes together. A scope that did not deliver leaves its range
 * unreviewed and is named, so the round establishes no coverage over that range; the scopes that
 * did deliver keep their findings, because a real rejection is never lost to a delivery failure.
 */
async function judgeReviewRound(
  input: ReviewRoundInput,
  scopes: TaskReviewScope[],
): Promise<TaskReviewRound> {
  const { context, pinned, provenance, crossCutting } = input
  const verdicts = await roundVerdicts(input, scopes)
  if (scopes.length === 0) {
    const packet = `${taskReviewPacket(reviewPacketInput(input))}\n\n${provenance}`
    const judged = await judgeDeliveredScope(context, verdicts, WHOLE_CHANGE, {
      context,
      pinned,
      packet,
      label: WHOLE_CHANGE,
    })
    if (judged === null) {
      return { findings: [], resolved: [], rejected: [], uncovered: [WHOLE_CHANGE] }
    }
    const rejected: string[] = []
    if (judged.verdict === "REJECT") {
      rejected.push(WHOLE_CHANGE)
    }
    return { findings: judged.findings, resolved: judged.resolved ?? [], rejected, uncovered: [] }
  }
  const rangeScopeIds = scopes.map((scope) => scope.id)
  const judgedScopes = [...scopes]
  if (crossCutting) {
    judgedScopes.push(crossCuttingScope())
  }
  const { deps } = context
  const shown = scopeChanges(input, scopes)
  let chain = Promise.resolve()
  const persist = (): Promise<void> => {
    const next = chain.then(() => saveCheckpoint(deps.root, context.checkpoint))
    chain = next.catch(() => undefined)
    return next
  }
  const judgements = await mapBounded(
    judgedScopes,
    REVIEWER_SLOTS,
    async (scope, index, itemSignal) => {
      const known = reusableVerdict(verdicts, scope.id)
      if (known !== undefined) {
        return known
      }
      const release = await reviewerSlots().acquire(itemSignal)
      try {
        const packet = `${taskScopePacket(reviewPacketInput(input, shown[index]), scopeInput(scope))}\n\n${provenance}`
        return await judgeDeliveredScope(context, verdicts, scope.id, {
          context,
          pinned,
          packet,
          scope: scopeReview(scope, rangeScopeIds),
          label: scope.id,
          note: scopeNote(scope, index, judgedScopes.length),
          signal: itemSignal,
          persist,
        })
      } finally {
        release()
      }
    },
    { parent: deps.taskSignal },
  )
  return collectScopeFindings(judgedScopes, judgements)
}

function collectScopeFindings(
  judgedScopes: readonly TaskReviewScope[],
  judgements: readonly (Verdict | null)[],
): TaskReviewRound {
  const findings: Finding[] = []
  const resolved: string[] = []
  const rejected: string[] = []
  const uncovered: string[] = []
  judgements.forEach((judged, index) => {
    const { id } = judgedScopes[index] as TaskReviewScope
    if (judged === null) {
      uncovered.push(id)
      return
    }
    findings.push(...judged.findings)
    resolved.push(...(judged.resolved ?? []))
    if (judged.verdict === "REJECT") {
      rejected.push(id)
    }
  })
  return { findings: aggregateScopeFindings([findings]), resolved, rejected, uncovered }
}

/**
 * What each range scope's packet is shown of the task's changes since the rejected snapshot, in the scopes' order:
 * the hunks the scope holds in a round that judges only those changes, and nothing to add otherwise.
 */
function scopeChanges(
  input: Pick<ReviewRoundInput, "diff" | "changesOnly">,
  scopes: readonly TaskReviewScope[],
): (LedgerChanges | undefined)[] {
  if (!input.changesOnly) {
    return []
  }
  return changesByScope(input.diff, scopes).map((diff) => ({ kind: "scope", diff }))
}

/** Use the commit for a whole verdict and its tree to carry partial progress across a recommit. */
async function roundVerdicts(input: ReviewRoundInput, scopes: readonly TaskReviewScope[]) {
  const { pinned, context } = input
  let tree = pinned.head
  if (scopes.length > 0) {
    tree = await revParse(context.worktree, `${pinned.head}^{tree}`)
  }
  return deliveredVerdicts(context, roundInputsKey(input, scopes, tree))
}

/** The common material of a round, excluding the provenance's transient snapshot commit. */
type RoundMaterial = Omit<ReviewRoundInput, "pinned" | "provenance">

/**
 * Bind delivered scopes to the reviewed tree, approved revision, reviewer packet and exact partition.
 * A resumed scoped review can commit the same tree again under a different commit id.
 */
function roundInputsKey(
  input: RoundMaterial,
  scopes: readonly TaskReviewScope[],
  tree: string,
): string {
  const { checkpoint, deps, task } = input.context
  return sha256Hex(
    JSON.stringify([
      tree,
      approvedPlanRef(checkpoint),
      taskChecks(task, deps.config).map(gateExecutionIdentity),
      sha256Hex(taskReviewPacket(reviewPacketInput(input))),
      input.ledger,
      input.changesOnly,
      input.crossCutting,
      scopes.map((scope) => sha256Hex(JSON.stringify(scope))),
    ]),
  )
}

/**
 * The verdicts this round already delivered under `key`. Verdicts delivered under other inputs are
 * dropped, because a new round judges new material.
 */
function deliveredVerdicts(context: TaskRunContext, key: string): ReviewRoundVerdicts["verdicts"] {
  const { tstate } = context
  if (tstate.reviewRound?.key !== key) {
    tstate.reviewRound = { key, verdicts: {} }
  }
  return tstate.reviewRound.verdicts
}

/**
 * The verdict the round already delivered for scope `id`, to reuse in place of a new judgement. A
 * verdict a checkpoint saved before the reviewer's word was kept has none: nothing says whether
 * its reviewer accepted, so it is never reused and its scope is judged again.
 */
function reusableVerdict(
  verdicts: ReviewRoundVerdicts["verdicts"],
  id: string,
): Verdict | undefined {
  const known = verdicts[id]
  if (known?.verdict === undefined) {
    return undefined
  }
  return { ...known, verdict: known.verdict }
}

/**
 * One scope's verdict, reused when the round already delivered it and otherwise judged now and
 * recorded on the checkpoint as soon as it arrives, so an interrupted round loses nothing.
 */
async function judgeDeliveredScope(
  context: TaskRunContext,
  verdicts: ReviewRoundVerdicts["verdicts"],
  id: string,
  request: ScopeReviewRequest,
): Promise<Verdict | null> {
  const known = reusableVerdict(verdicts, id)
  if (known !== undefined) {
    return known
  }
  await announceTaskStep(
    context.deps,
    context.task.id,
    `reviewing scope ${id} of the delivered change`,
    "review",
  )
  const judged = await judgeScope(request)
  if (judged === null) {
    return null
  }
  const persist = request.persist ?? (() => saveCheckpoint(context.deps.root, context.checkpoint))
  verdicts[id] = {
    verdict: judged.verdict,
    findings: judged.findings,
    ...(judged.resolved && { resolved: judged.resolved }),
  }
  await persist()
  return judged
}

/** What a task review round judges: the snapshot, its scopes and the material every scope sees. */
interface ReviewRoundInput {
  context: TaskRunContext
  pinned: CheckoutState
  /** The whole diff under review. */
  diff: string
  /** The classes the task's earlier rejected rounds left open, when it has any. */
  ledger?: OpenLedger
  /** The host's provenance of the reviewed snapshot. */
  provenance: string
  /** Whether `diff` is only the change since a rejected snapshot. */
  changesOnly: boolean
  /** Whether the cross-cutting scope judges this round, which a changes-only round may skip. */
  crossCutting: boolean
}

/** What a task review packet carries besides the brief. */
type TaskReviewPacketInput = Parameters<typeof taskReviewPacket>[0]

/** What one bounded scope's packet carries. */
type ReviewScopeInput = Parameters<typeof taskScopePacket>[1]

/**
 * The brief's own inputs for one review packet, with the host's evidence and its ledger. `shown` is what a range
 * scope's ledger shows of the task's changes; a packet without it holds the round's whole diff, which its ledger
 * names instead of repeating when that diff is the changes.
 */
function reviewPacketInput(input: RoundMaterial, shown?: LedgerChanges): TaskReviewPacketInput {
  const { context, changesOnly } = input
  const { deps, task } = context
  if (!context.gatesOutput) {
    throw new Error("Task review requires host task gate evidence")
  }
  let changes: LedgerChanges = { kind: "unmeasured" }
  if (changesOnly) {
    changes = shown ?? { kind: "above" }
  }
  return {
    plan: deps.plan,
    task,
    diff: input.diff,
    instructions: context.instructions,
    root: context.worktree,
    toolCalling: deps.toolCalling,
    evidence: context.gatesOutput,
    ...(context.contractDrift && { drift: context.contractDrift }),
    ...(input.ledger !== undefined && { ledger: reviewLedgerSection(input.ledger, changes) }),
    ...(changesOnly && { changesOnly: true }),
  }
}

/** The scope's own inputs for one review packet. */
function scopeInput(scope: TaskReviewScope): ReviewScopeInput {
  return {
    id: scope.id,
    description: scopeDescription(scope),
    material: scopeMaterial(scope),
    ...(scope.crossCutting === true && { crossCutting: true }),
  }
}

export {
  deliveredVerdicts,
  judgeReviewRound,
  REVIEWER_SLOTS,
  reusableVerdict,
  reviewScopes,
  roundInputsKey,
  type TaskReviewRound,
}

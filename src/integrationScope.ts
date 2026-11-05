import { checkoutSnapshot } from "./checkoutSnapshot.ts"
import type { Checkpoint } from "./checkpointTypes.ts"
import { resolvedRoleModel } from "./factoryContext.ts"
import { IntegrationReviewStoppedError, runStopRequested } from "./factoryStop.ts"
import type { FactoryDeps, IntegrationRoundOptions } from "./factoryTypes.ts"
import { shortOid } from "./git.ts"
import { diffOmittingLockfiles } from "./gitMerge.ts"
import { diffNameOnly, statusClean } from "./gitStatus.ts"
import type { IntegrationDecision, IntegrationReviewRequest } from "./integrationReviewTypes.ts"
import { integrationVerdict } from "./integrationVerdict.ts"
import { collectInstructionFiles, type InstructionFiles } from "./promptsInstructions.ts"
import { integrationBriefPacket } from "./promptsIntegration.ts"
import type { Finding, Plan } from "./types.ts"

/** A read-only integration reviewer changed its isolated review checkout or the pinned checkout. */
class IntegrationReviewChangedError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "IntegrationReviewChangedError"
  }
}

async function judgeIntegrationScope(
  options: IntegrationRoundOptions,
  snapshot: string,
  request: IntegrationReviewRequest,
): Promise<IntegrationDecision | null> {
  const { deps, integrationWorktree, round } = options
  if (await runStopRequested(deps)) {
    throw new IntegrationReviewStoppedError()
  }
  await assertIntegrationSnapshot(integrationWorktree, snapshot)
  const worktree = request.directory ?? integrationWorktree
  let choice8: string
  if (request.label) {
    choice8 = `: ${request.label}`
  } else {
    choice8 = ""
  }
  deps.log(
    `Integration review round ${round}${choice8}; ${Buffer.byteLength(request.packet)} UTF-8 packet bytes`,
  )
  let decision: IntegrationDecision | null
  try {
    decision = await integrationVerdict({
      deps,
      worktree,
      round,
      packet: request.packet,
      label: request.label,
      id: request.id,
      // Every bounded review request already carries the run signal (linked with
      // its sibling scopes' signal when partitioned); the run signal covers a bare call.
      signal: request.signal ?? deps.signal,
    })
    if (!(await statusClean(worktree))) {
      throw new IntegrationReviewChangedError(
        "Integration reviewer changed its isolated review checkout",
      )
    }
  } finally {
    await assertIntegrationSnapshot(integrationWorktree, snapshot)
  }
  if (await runStopRequested(deps)) {
    throw new IntegrationReviewStoppedError()
  }
  return decision
}

async function assertIntegrationSnapshot(worktree: string, snapshot: string): Promise<void> {
  if (!(await checkoutUnchanged(worktree, snapshot))) {
    throw new IntegrationReviewChangedError("Integration reviewer changed the pinned checkout")
  }
}

/**
 * Whether the pinned integration checkout is unchanged since review began.
 * Snapshot equality alone suffices: `pinIntegrationReview` takes the
 * snapshot right after `statusClean` passes, and the snapshot hashes HEAD's
 * rev-parse output, the branch, staged and unstaged diffs, porcelain status and
 * every untracked entry, so an equal snapshot means the same HEAD and a checkout
 * that is still clean.
 */
async function checkoutUnchanged(worktree: string, snapshot: string): Promise<boolean> {
  return (await checkoutSnapshot(worktree)) === snapshot
}

async function integrationReviewPacket(options: {
  deps: FactoryDeps
  checkpoint: Checkpoint
  worktree: string
  round: number
  gatesOutput: string
  base: string
  head: string
  previousFindings?: Finding[]
  scopeNote?: string
}): Promise<{ packet: string }> {
  const { deps, worktree, round, gatesOutput, base, head, previousFindings, scopeNote } = options
  const { plan, config, log } = deps
  const instructions = await collectReviewInstructions(worktree, plan, base, head)
  const model = resolvedRoleModel(config, "architect")
  log(
    `integration review round ${round} — a fresh read-only subagent on ${model} judges ${shortOid(base)}..${shortOid(head)}`,
  )
  const packet = integrationBriefPacket({
    plan,
    worktree,
    base,
    head,
    instructions,
    gatesOutput,
    diff: await diffOmittingLockfiles(worktree, base, head),
    previousFindings,
    scopeNote,
    toolCalling: deps.toolCalling,
  })
  return { packet }
}

/** Instructions relevant to the complete reviewed plan plus every changed path. */
async function collectReviewInstructions(
  worktree: string,
  plan: Plan,
  base: string,
  head: string,
): Promise<InstructionFiles> {
  const changedPaths = await diffNameOnly(worktree, ["--no-renames", base, head])
  return collectInstructionFiles(worktree, [
    ...plan.tasks.flatMap((task) => task.touches),
    ...changedPaths,
  ])
}

export {
  checkoutUnchanged,
  collectReviewInstructions,
  IntegrationReviewChangedError,
  integrationReviewPacket,
  judgeIntegrationScope,
}

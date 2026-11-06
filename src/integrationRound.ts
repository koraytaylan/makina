import { saveCheckpoint } from "./checkpoint.ts"
import { repairFactoryPlanRecord } from "./factoryContext.ts"
import { blockingFindings, compactFindings } from "./factoryFindings.ts"
import { runStopRequested } from "./factoryStop.ts"
import type { FactoryDeps, IntegrationRound, IntegrationRoundOptions } from "./factoryTypes.ts"
import { integrationFix } from "./integrationFix.ts"
import { runIntegrationGateSweep } from "./integrationGates.ts"
import { checkedIntegrationVerdict } from "./integrationReviewPin.ts"
import { protectedRecordBlock } from "./planAmendment.ts"
import { roleMilestone } from "./sessionActivity.ts"
import { INTEGRATION_CARD, reportTaskStage } from "./taskStages.ts"
import type { Finding } from "./types.ts"

/**
 * Run one integration round on the plan checkout: repair the plan record, sweep
 * the integration gates, then review, fix, amend or accept on the outcome.
 */
async function integrationReviewRound(options: IntegrationRoundOptions): Promise<IntegrationRound> {
  const { deps, checkpoint, integrationWorktree, round, progress } = options
  if (await runStopRequested(deps)) {
    return { kind: "stop", started: false }
  }
  await repairFactoryPlanRecord(deps, checkpoint, integrationWorktree)
  const sweep = await runIntegrationGateSweep(options)
  if (!Array.isArray(sweep)) {
    return sweep
  }
  const gatesOutput = sweep.map((result) => result.output).join("\n")
  reportTaskStage(deps, INTEGRATION_CARD, "review", {
    note: `round ${round}`,
    model: deps.config.models.architect,
  })
  const reviewed = await checkedIntegrationVerdict(options, gatesOutput)
  // Gates and the review already ran, so this round counts toward the budget.
  if (reviewed.kind === "stop") {
    return { kind: "stop", started: true, concurrent: reviewed.concurrent }
  }
  if (reviewed.kind === "changed") {
    return changedReviewCheckout(round)
  }
  if (reviewed.kind === "blocked") {
    return reviewed
  }
  const { verdict } = reviewed
  if (verdict?.verdict === "ACCEPT") {
    deps.log(`integration round ${round}: ACCEPT`)
    return { kind: "accept" }
  }
  if (verdict === null) {
    return retryIntegrationReview(deps, round)
  }
  // A bare REJECT still blocks: a reviewer that supplies no actionable finding
  // cannot be treated as an accepted minor-only result.
  let choice3: Finding[]
  if (verdict.findings.length > 0) {
    choice3 = verdict.findings
  } else {
    choice3 = [
      {
        title: "integration reviewer rejected the scope without actionable findings",
        severity: "blocker" as const,
      },
    ]
  }
  const findings = choice3
  const blocking = blockingFindings(findings)
  if (blocking.length === 0) {
    return acceptMinorFindings(deps, round, findings)
  }
  const protectedRecord = await protectedRecordBlock({
    deps,
    checkpoint,
    integrationWorktree,
    round,
    blocking,
    progress,
  })
  if (protectedRecord) {
    return protectedRecord
  }
  return await integrationFixPass(options, findings, blocking, !verdict.incomplete)
}

/**
 * Send a rejected review's blocking findings to one fix pass. The in-flight
 * action is persisted first so a thrown fix-pass failure still names this
 * round's review rather than an earlier settled round. A fix after an
 * `incomplete` review is not `complete`, so convergence never judges it by that review.
 */
async function integrationFixPass(
  options: IntegrationRoundOptions,
  findings: Finding[],
  blocking: Finding[],
  complete: boolean,
): Promise<IntegrationRound> {
  const { deps, checkpoint, integrationWorktree, round, progress } = options
  const minor = findings.length - blocking.length
  deps.log(
    `integration round ${round}: REJECT with ${blocking.length} blocking finding(s) (${minor} minor recorded), running a fix pass`,
  )
  let rejected = `round ${round}: review rejected ${blocking.length} blocking finding(s) (${minor} minor recorded)`
  if (!complete) {
    rejected += " by an incomplete review"
  }
  progress.lastDetail = `${rejected}; fix pass running`
  reportTaskStage(deps, INTEGRATION_CARD, "fix", {
    note: `round ${round}: ${blocking[0]?.title ?? rejected}`,
    model: deps.config.models.architect,
  })
  await saveCheckpoint(deps.root, checkpoint)
  const changed = await integrationFix(deps, { integrationWorktree, findings: blocking, round })
  let choice4: "committed changes" | "made no product change"
  if (changed) {
    choice4 = "committed changes"
  } else {
    choice4 = "made no product change"
  }
  return {
    kind: "fix",
    changed,
    findings: blocking.length,
    complete,
    detail: `${rejected}; fix pass ${choice4}`,
  }
}

/** A reviewer that mutated its checkout invalidates the snapshot without a code fix. */
function changedReviewCheckout(round: number): IntegrationRound {
  return {
    kind: "fix",
    changed: false,
    detail: `round ${round}: reviewer changed its checkout; a fresh review is required`,
  }
}

/** A review without a verdict is a delivery failure; retry the same head without a blind fix. */
function retryIntegrationReview(deps: FactoryDeps, round: number): IntegrationRound {
  deps.log(
    `integration round ${round}: review produced no valid verdict; retrying without a code change`,
  )
  return {
    kind: "retry",
    detail: `round ${round}: review produced no valid verdict; retrying the same head without a blind fix`,
  }
}

/**
 * Close the plan over minor observations; they are follow-ups, not blockers,
 * and travel with the acceptance so the host records them in the plan's
 * STATUS.md run entry and the landing commit.
 */
async function acceptMinorFindings(
  deps: FactoryDeps,
  round: number,
  findings: Finding[],
): Promise<IntegrationRound> {
  const count = findings.length
  const detail = `round ${round}: accepted with ${count} minor finding(s) recorded as follow-ups`
  deps.log(detail)
  await roleMilestone(
    deps.api,
    deps.invokingSessionID,
    `Integration review accepted with ${count} minor finding(s) recorded as follow-ups in the plan's STATUS.md and landing commit.`,
    { stage: "review", round, minorFindings: count },
  )
  return { kind: "accept", detail, followUps: compactFindings(findings) }
}

export { integrationReviewRound }

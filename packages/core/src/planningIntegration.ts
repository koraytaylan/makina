/** Whole-plan integration review rounds: affected plans are re-authored until the review converges or its budget is exhausted. */
import { revParse } from "./gitRepository.ts"
import { findingMessages, PlanningBudgetError, type PlanningFinding } from "./planningFindings.ts"
import { pinnedSourceEvidence } from "./planningOverlap.ts"
import { authorPlan, recordUnresolved } from "./planningPass.ts"
import { review } from "./planningReview.ts"
import type { PlanningState } from "./planningState.ts"
import type { PlanningRun } from "./planningTypes.ts"

async function parallel(run: PlanningRun, work: Array<() => Promise<unknown>>): Promise<void> {
  const settled = await Promise.allSettled(
    work.map(async (item) => {
      try {
        return await item()
      } catch (error) {
        run.controller.abort(error)
        throw error
      }
    }),
  )
  const failed = settled.find((result) => result.status === "rejected")
  if (failed?.status === "rejected") {
    throw run.controller.signal.reason ?? failed.reason
  }
}

/**
 * Bounded high-level review: every correction round re-authors only affected plans
 * (each with its own fresh planCriticIterations budget, so the worst case is
 * integrationReviewIterations x planCriticIterations architect passes per affected
 * plan) and re-reviews with the prior findings as corrective feedback.
 * integrationReviewIterations is a hard total of review rounds here: the factory's
 * convergence extension (strictly fewer findings per round) does not apply.
 */
async function integration(
  state: PlanningState,
  request: { parent: string; run: PlanningRun; round?: number; previous?: PlanningFinding[] },
): Promise<string> {
  const { parent, run, round = 0, previous = [] } = request
  const head = await revParse(run.record.directory, "HEAD")
  let choice2: string
  if (previous.length > 0) {
    choice2 = JSON.stringify(previous)
  } else {
    choice2 = ""
  }
  const rounds = run.config.integrationReviewIterations
  run.card?.step({ kind: "integrating", round: round + 1, rounds })
  const findings = await review(state, parent, run, {
    feedback: choice2,
    evidence: await pinnedSourceEvidence(
      run.record.directory,
      run.record.plans.map((plan) => plan.slug),
    ),
  })
  if ((await revParse(run.record.directory, "HEAD")) !== head) {
    throw new Error("planning branch changed during integration review")
  }
  if (findings.length === 0) {
    return head
  }
  if (round + 1 >= rounds) {
    await recordUnresolved(run, "integration", JSON.stringify(findings))
    throw new PlanningBudgetError(
      `integration review budget exhausted: ${JSON.stringify(findings)}`,
      `The last integration review still found: ${findingMessages(findings)}`,
    )
  }
  const affected = run.record.plans.filter((plan) =>
    findings.some((finding) => finding.plan === plan.slug),
  )
  run.card?.step({ kind: "reauthoring", plans: affected.length, round: round + 1, rounds })
  await parallel(
    run,
    affected.map(
      (plan) => () => authorPlan(state, { parent, run, plan, feedback: JSON.stringify(findings) }),
    ),
  )
  return await integration(state, { parent, run, round: round + 1, previous: findings })
}

export { integration, parallel }

/** The repair/review loop's stage, bounded pass counts, accumulated failure history and terminal outcome. */
import type { TaskProgress } from "./taskOrchestratorTypes.ts"
import type { FactoryConfig } from "./types.ts"

/**
 * The bookkeeping one repair driver advances: every rejection is recorded in `history`,
 * and both architect and review passes are bounded by `integrationReviewIterations`.
 * Once `terminal` is set, the repair has a final outcome.
 */
class RepairLedger {
  stage: TaskProgress["stage"] = "architect"
  architectPasses = 0
  reviewPasses = 0
  readonly history: string[] = []
  terminal?: TaskProgress
  private readonly config: Pick<FactoryConfig, "integrationReviewIterations">

  constructor(config: Pick<FactoryConfig, "integrationReviewIterations">) {
    this.config = config
  }

  /** Whether the architect pass budget is spent. */
  architectBudgetSpent(): boolean {
    return this.architectPasses >= this.config.integrationReviewIterations
  }

  /** Record a rejection and return the repair to a fresh architect pass, unless the budget is spent. */
  reject(evidence: string): TaskProgress {
    this.history.push(`${this.stage} failure:\n${evidence}`)
    this.stage = "architect"
    if (this.architectBudgetSpent()) {
      return this.fail("Architect could not close the repair and independent review")
    }
    return this.progress(
      `${this.history.join("\n\n")}\nUse the accumulated failure evidence to guide the next architect repair; do not blindly repeat the prior approach or delegate to a developer.`,
    )
  }

  /**
   * A reviewer reply that cannot be accepted for its format alone: the repair is unchanged,
   * so the next advance spawns a fresh independent reviewer, until the review budget runs out.
   */
  reviewAgain(evidence: string): TaskProgress {
    this.history.push(`review failure:\n${evidence}`)
    if (this.reviewPasses >= this.config.integrationReviewIterations) {
      return this.fail("Independent review budget exhausted")
    }
    return this.progress(
      `${this.history.join("\n\n")}\nThe repair is unchanged and was not rejected; a fresh independent reviewer must verify it.`,
    )
  }

  progress(evidence: string): TaskProgress {
    return { stage: this.stage, done: false, evidence }
  }

  fail(reason: string): TaskProgress {
    const detail = `${reason}; repair remains blocked, not accepted.\n${this.history.join("\n\n")}`
    this.terminal = {
      stage: "failed",
      done: true,
      evidence: detail,
      outcome: { ok: false, detail },
    }
    return this.terminal
  }
}

export { RepairLedger }

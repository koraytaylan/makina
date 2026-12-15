/** The repair/review loop's stage, bounded pass counts, accumulated failure history and terminal outcome. */
import { excerpt } from "./excerpt.ts"
import { MAX_ROLE_SESSION_RECOVERIES } from "./factoryRoleSessions.ts"
import type { TaskProgress } from "./taskDriveTypes.ts"
import type { FactoryConfig } from "./types.ts"

/** Most questions one paused repair asks, so the answers fit one reply. */
const MAX_REPAIR_QUESTIONS = 20

/** Longest question, in characters, a paused repair shows; a longer one is excerpted. */
const MAX_REPAIR_QUESTION_CHARACTERS = 1000

/**
 * The bookkeeping one repair driver advances: every rejection is recorded in `history`,
 * and both architect and review passes are bounded by `integrationReviewIterations`.
 * Once `terminal` is set, the repair has a final outcome.
 */
/** Most recent failure entries the chat shows; the full history is journaled. */
const CHAT_HISTORY_ENTRIES = 3
/** Longest text one history entry shows in the chat. */
const CHAT_HISTORY_CHARACTERS = 400

/** The last few failure entries, each shortened, for the chat; the journal holds the whole history. */
function recentHistory(history: readonly string[]): string {
  return history
    .slice(-CHAT_HISTORY_ENTRIES)
    .map((entry) => excerpt(entry, CHAT_HISTORY_CHARACTERS))
    .join("\n\n")
}

class RepairLedger {
  stage: TaskProgress["stage"] = "architect"
  architectPasses = 0
  reviewPasses = 0
  reviewDeliveryRetries = 0
  sessionRecoveries = 0
  /** The latest independent review's findings; a host-side failure after them still asks these. */
  private reviewFindings: readonly string[] = []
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
  reject(evidence: string, findings: readonly string[] = []): TaskProgress {
    this.history.push(`${this.stage} failure:\n${evidence}`)
    this.stage = "architect"
    this.reviewDeliveryRetries = 0
    if (findings.length > 0) {
      this.reviewFindings = findings
    }
    if (this.architectBudgetSpent()) {
      return this.exhausted("Architect could not close the repair and independent review")
    }
    return this.progress(
      `${this.history.join("\n\n")}\nUse the accumulated failure evidence to guide the next architect repair; do not blindly repeat the prior approach or delegate to a developer.`,
    )
  }

  /**
   * The architect budget is spent without an accepted repair. When an independent review rejected
   * the repair with findings, the repair ends asking the user to apply or answer each one; re-running
   * the repair with those answers starts a fresh budget. Otherwise it fails, like any repair that
   * does not close: a host-side failure has no finding a person could answer.
   */
  exhausted(reason: string): TaskProgress {
    if (this.reviewFindings.length === 0) {
      return this.fail(reason)
    }
    return this.pause(this.reviewFindings)
  }

  /** The repair stops for the user's answers to these reviewer findings, never accepted and never a plain failure. */
  private pause(findings: readonly string[]): TaskProgress {
    const questions = findings
      .slice(0, MAX_REPAIR_QUESTIONS)
      .map((question) => excerpt(question, MAX_REPAIR_QUESTION_CHARACTERS))
    const numbered = questions.map((question, index) => `${index + 1}. ${question}`).join("\n")
    const detail = `The repair needs your answers before it can continue. Answer each question, then re-run the repair with your answers added to the request.\n${numbered}\n\n${recentHistory(this.history)}`
    this.terminal = {
      stage: "failed",
      done: true,
      evidence: detail,
      outcome: { ok: false, detail, questions },
    }
    return this.terminal
  }

  /**
   * A reviewer reply that cannot be accepted for its format alone: the repair is unchanged,
   * so the next advance spawns a fresh independent reviewer, until the review budget runs out.
   */
  reviewAgain(evidence: string): TaskProgress {
    this.history.push(`review failure:\n${evidence}`)
    this.reviewDeliveryRetries += 1
    if (this.reviewDeliveryRetries >= this.config.integrationReviewIterations) {
      return this.fail("Independent review budget exhausted")
    }
    return this.progress(
      `${this.history.join("\n\n")}\nThe repair is unchanged and was not rejected; a fresh independent reviewer must verify it.`,
    )
  }

  /**
   * A role session lost before its stage was judged: the stage keeps its pass and its next advance
   * restarts it, spending only {@link MAX_ROLE_SESSION_RECOVERIES}. A budget spent fails the repair.
   */
  recoverSession(loss: string): TaskProgress {
    this.sessionRecoveries += 1
    if (this.sessionRecoveries > MAX_ROLE_SESSION_RECOVERIES) {
      return this.fail(`Role session recovery budget exhausted: ${loss}`)
    }
    if (this.stage === "review") {
      this.reviewPasses -= 1
    } else {
      this.architectPasses -= 1
    }
    return this.progress(`${loss}\nThe host restarts the stage in a fresh session.`)
  }

  progress(evidence: string): TaskProgress {
    return { stage: this.stage, done: false, evidence }
  }

  fail(reason: string): TaskProgress {
    const detail = `${reason}; repair remains blocked, not accepted.\n${recentHistory(this.history)}`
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

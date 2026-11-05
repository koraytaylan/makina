import { expect, test } from "bun:test"
import type { IntegrationProgress } from "../src/checkpointTypes.ts"
import { settleFixProgress } from "../src/factoryIntegration.ts"
import type { IntegrationRound } from "../src/factoryTypes.ts"

type FixRound = Extract<IntegrationRound, { kind: "fix" }>

/** A complete review with `findings` blocking findings, followed by a fix that did or did not commit. */
function reviewed(findings: number, changed: boolean): FixRound {
  return { kind: "fix", changed, findings, complete: true, detail: "" }
}

/** Settle each round in order, returning `stalled` after every round. */
function settle(progress: IntegrationProgress, rounds: FixRound[]): number[] {
  return rounds.map((round) => {
    settleFixProgress(progress, round)
    return progress.stalled
  })
}

/** Mirrors `integration_review_iterations = 2`: the loop fails closed once `stalled` reaches it. */
const NO_PROGRESS_CAP = 2
/** Blocking-finding counts of successive complete reviews. */
const FIRST_REVIEW = 5
const IMPROVED_REVIEW = 4
const REGRESSED_REVIEW = 6
const LOWER_REVIEW = 3
const LOWEST_REVIEW = 2
/** Stalled-round tallies after each settled round. */
const ONE_STALLED = 1
const TWO_STALLED = 2

test("a committed fix is judged by the next complete review, so a regression is never progress", () => {
  const progress: IntegrationProgress = { rounds: 0, stalled: 0 }
  // Reviews 5 (no change), 4 (fix commits), then 6: round 2's fix made things worse.
  const stalled = settle(progress, [
    reviewed(FIRST_REVIEW, false),
    reviewed(IMPROVED_REVIEW, true),
    reviewed(REGRESSED_REVIEW, true),
  ])
  expect(stalled).toEqual([ONE_STALLED, ONE_STALLED, TWO_STALLED])
  expect(progress.stalled).toBeGreaterThanOrEqual(NO_PROGRESS_CAP)
  expect(progress.lastFindings).toBe(IMPROVED_REVIEW)
  // Round 3's own committed fix still awaits a judgment the budget will not allow.
  expect(progress.pendingFix).toBe(true)
})

test("a committed fix followed by a strictly lower complete review resets the stalled budget", () => {
  const progress: IntegrationProgress = { rounds: 0, stalled: 0 }
  const stalled = settle(progress, [
    reviewed(FIRST_REVIEW, false),
    reviewed(IMPROVED_REVIEW, true),
    reviewed(LOWER_REVIEW, false),
  ])
  // Round 2 is credited when round 3 reports fewer findings; round 3's own empty fix then stalls.
  expect(stalled).toEqual([ONE_STALLED, ONE_STALLED, ONE_STALLED])
  expect(progress.lastFindings).toBe(LOWER_REVIEW)
  expect(progress.pendingFix).toBeUndefined()
  settleFixProgress(progress, reviewed(LOWEST_REVIEW, true))
  settleFixProgress(progress, reviewed(1, true))
  expect(progress.stalled).toBe(0)
})

test("the first committed fix is not progress until a later complete review judges it", () => {
  const progress: IntegrationProgress = { rounds: 0, stalled: 0 }
  settleFixProgress(progress, reviewed(FIRST_REVIEW, true))
  expect(progress.pendingFix).toBe(true)
  expect(progress.stalled).toBe(0)
  settleFixProgress(progress, reviewed(FIRST_REVIEW, true))
  // An equal count is not strictly fewer, so the earlier fix stalls once.
  expect(progress.stalled).toBe(1)
})

test("incomplete reviews and gate or record repair rounds stall without judging a pending fix", () => {
  const progress: IntegrationProgress = { rounds: 0, stalled: 0 }
  settleFixProgress(progress, reviewed(IMPROVED_REVIEW, true))
  settleFixProgress(progress, { kind: "fix", changed: true, detail: "gate repair" })
  settleFixProgress(progress, {
    kind: "fix",
    changed: false,
    findings: 1,
    complete: false,
    detail: "incomplete review",
  })
  expect(progress.stalled).toBe(TWO_STALLED)
  // The incomplete count neither lowers the best count nor judges the pending fix.
  expect(progress.lastFindings).toBe(IMPROVED_REVIEW)
  expect(progress.pendingFix).toBe(true)
  settleFixProgress(progress, reviewed(LOWEST_REVIEW, false))
  expect(progress.stalled).toBe(ONE_STALLED)
  expect(progress.lastFindings).toBe(LOWEST_REVIEW)
})

test("a malformed persisted pending marker never credits progress", () => {
  const progress = {
    rounds: 1,
    stalled: 1,
    lastFindings: IMPROVED_REVIEW,
    pendingFix: "yes",
  } as unknown as IntegrationProgress
  settleFixProgress(progress, reviewed(1, false))
  // Only this round's empty fix stalls; the malformed marker judges nothing.
  expect(progress.stalled).toBe(TWO_STALLED)
})

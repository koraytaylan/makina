import { expect, test } from "bun:test"
import type { DashboardPlan } from "../src/dashboardTypes.ts"
import { type FactoryActivity, formatDuration, formatRemaining } from "../src/progress.ts"
import { restingRun, runPhase } from "../src/runPhase.ts"

const NOW = 1_800_000_000_000
const MINUTE_MS = 60_000
const SWEEP_MINUTES = 12
const REPAIR_MINUTES = 47
const GATES = 129
const COMPLETED = 56

/** A plan as the panel reads it, in the given run state and checkpoint phase. */
function plan(
  execution: DashboardPlan["execution"],
  checkpoint?: Partial<NonNullable<DashboardPlan["checkpoint"]>>,
): DashboardPlan {
  return {
    slug: "0018-sculpted-aeolia",
    execution,
    checkpoint,
  } as unknown as DashboardPlan
}

/** The activity record of a final sweep that started `SWEEP_MINUTES` ago. */
const SWEEP: FactoryActivity = {
  stage: "gates",
  label: "reprove-the-frame-budgets/look-budget",
  completed: COMPLETED,
  total: GATES,
  startedAt: NOW - SWEEP_MINUTES * MINUTE_MS,
  updatedAt: NOW,
  lastProgressAt: NOW,
}

test("a run in its final plan gates names the gate under way, its position, the time spent and what is left", () => {
  const phase = runPhase(plan("running", { phase: "integrating" }), SWEEP, NOW)
  expect(phase).toEqual({
    plan: "0018-sculpted-aeolia",
    tone: "work",
    headline: `Final plan gates ${COMPLETED + 1}/${GATES}`,
    detail: [
      "reprove-the-frame-budgets/look-budget",
      `${formatDuration(SWEEP_MINUTES * MINUTE_MS)} elapsed · ${formatRemaining(SWEEP, NOW)}`,
    ],
  })
})

test("a run that is working its tasks has no host phase, whatever an old activity record says", () => {
  expect(runPhase(plan("running", { phase: "running" }), SWEEP, NOW)).toBeUndefined()
  expect(runPhase(plan("running", { phase: "integrating" }), undefined, NOW)).toBeUndefined()
})

test("a manual repair names its stage without promising an automatic resume", () => {
  expect(
    runPhase({ ...plan("repairing"), manualRepair: true }, undefined, NOW, "checking"),
  ).toMatchObject({
    headline: "Repairing",
    detail: ["checking"],
  })
})

test("a run under automatic repair names how long and the blocker, never the finished sweep", () => {
  const failed = {
    phase: "failed" as const,
    failureReason: "final plan gate reprove-the-frame-budgets/look-budget failed",
    updatedAt: NOW - REPAIR_MINUTES * MINUTE_MS,
  }
  expect(runPhase(plan("repairing", failed), SWEEP, NOW)).toEqual({
    plan: "0018-sculpted-aeolia",
    tone: "repair",
    headline: "Automatic repair",
    detail: [
      `repairing for ${formatDuration(REPAIR_MINUTES * MINUTE_MS)}; the run resumes by itself`,
      "Blocker: final plan gate reprove-the-frame-budgets/look-budget failed",
    ],
  })
  expect(runPhase(plan("repairing"), undefined, NOW)).toEqual({
    plan: "0018-sculpted-aeolia",
    tone: "repair",
    headline: "Automatic repair",
    detail: [],
  })
})

test("a start and a requested stop are named; a run that is not live has no phase", () => {
  expect(runPhase(plan("starting"), undefined, NOW)?.headline).toBe("Starting")
  expect(runPhase(plan("stop requested"), undefined, NOW)?.headline).toBe("Stopping")
  for (const state of ["failed", "stopped", "complete", "not started", "interrupted"] as const) {
    expect(runPhase(plan(state, { phase: "integrating" }), SWEEP, NOW)).toBeUndefined()
  }
})

test("a feedback round starting on a delivered plan says so and promises no readiness proof", () => {
  const starting = runPhase(plan("starting", { phase: "review" }), undefined, NOW)
  expect(starting?.detail).toEqual([
    "starting a feedback round on the delivered request: checking the repository, with no readiness proof",
  ])
  expect(runPhase(plan("starting"), undefined, NOW)?.detail).toEqual([
    "proving readiness: the preflight and execution witnesses in fresh checkouts",
  ])
})

test("a landing has no position, since its total is one step", () => {
  const landing: FactoryActivity = { ...SWEEP, stage: "landing", label: "landing plan", total: 0 }
  expect(runPhase(plan("running", { phase: "integrating" }), landing, NOW)?.headline).toBe(
    "Landing the plan",
  )
})

test("at rest the newest run that failed, stopped or was interrupted is named with its cause and how to resume it", () => {
  const older = { ...plan("failed", { failureReason: "old blocker", updatedAt: NOW - MINUTE_MS }) }
  const newest = {
    ...plan("stopped", {
      stopReason: "3 automatic repairs left the run no closer to done",
      updatedAt: NOW,
    }),
    slug: "0019-seasons",
  }
  expect(restingRun([older, newest, plan("complete", { updatedAt: NOW + 1 })])).toEqual({
    plan: "0019-seasons",
    tone: "wait",
    headline: "Run stopped",
    detail: [
      "3 automatic repairs left the run no closer to done",
      "/makina-implement 0019-seasons resumes it",
    ],
  })
  expect(restingRun([older])).toEqual({
    plan: "0018-sculpted-aeolia",
    tone: "failed",
    headline: "Run failed",
    detail: ["old blocker", "/makina-implement 0018-sculpted-aeolia resumes it"],
  })
})

test("at rest a checkout with no run that waits for a person names none", () => {
  expect(restingRun([])).toBeUndefined()
  expect(restingRun([plan("complete", { updatedAt: NOW }), plan("not started")])).toBeUndefined()
  expect(restingRun([plan("running", { updatedAt: NOW })])).toBeUndefined()
})

test("a start proving readiness names the gate it is on, with its time spent, once a preflight gate has started", () => {
  const readiness: FactoryActivity = {
    stage: "preflight",
    label: "store-atomicity-cases/cases-constraints/cases-registration-pattern",
    completed: 0,
    total: 0,
    startedAt: NOW - MINUTE_MS,
    updatedAt: NOW,
    lastProgressAt: NOW,
  }
  const phase = runPhase(plan("starting"), readiness, NOW)
  expect(phase?.headline).toBe("Readiness proof")
  expect(phase?.detail[0]).toBe(readiness.label)
  expect(phase?.detail[1]).toContain(formatDuration(MINUTE_MS))
})

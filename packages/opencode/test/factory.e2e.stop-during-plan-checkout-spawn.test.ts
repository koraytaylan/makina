/** A stop that reaches the spawn of a role working in the plan checkout: no session is created for it, and nothing is spent or kept. */
import { expect, test } from "bun:test"
import { loadCheckpoint } from "@makina/core/checkpoint.ts"
import { gitOk } from "@makina/core/git.ts"
import { planBlockerReport } from "@makina/core/test/developerReport.ts"
import { PLAN_SLUG } from "./factoryE2eConflictHelpers.ts"
import {
  addNotice,
  correctionSessions,
  NOTICE_GATE,
  planBranchSubjects,
  planCheckout,
  spentCorrections,
} from "./factoryE2eCorrectionHelpers.ts"
import type { Script } from "./factoryE2eFakeSession.ts"
import { FACTORY_TEST_TIMEOUT_MS, registerFactoryE2eHooks } from "./factoryE2eFixtures.ts"
import { type Harness, harness } from "./factoryE2eHarness.ts"
import { amendersOf } from "./factoryE2eRunHelpers.ts"
import { ACCEPT, DEVELOP, verdictReply } from "./factoryE2eScripts.ts"
import {
  createdTitles,
  type SpawnStop,
  STOP_MOMENTS,
  type StopMoment,
  stopAtSpawn,
} from "./spawnSignalFixture.ts"

registerFactoryE2eHooks()

/** The spawn of the correction's architect in a run of one task, whose reviewer is the spawn after it. */
const CORRECTION_ARCHITECT_SPAWN = 2
const CORRECTION_REVIEWER_SPAWN = 3
/** The spawn of the amendment architect: after the developer, the consultation and the takeover architect. */
const AMENDMENT_SPAWN = 3

/** A harness whose run signal `stopAtSpawn` aborts at `at`, with the given settings applied before the run. */
async function stoppedRun(
  name: string,
  script: Script,
  at: { spawn: number; moment: StopMoment },
  settings: (h: Harness) => void = () => undefined,
): Promise<{ h: Harness; stop: SpawnStop }> {
  const controller = new AbortController()
  const h = await harness(name, "true", script, { signal: controller.signal })
  settings(h)
  return { h, stop: stopAtSpawn(h.api, controller, at) }
}

/** A plan tier that fails on one gate no task satisfies, judged only by the final sweep. */
function failingPlanTier(h: Harness): void {
  h.config.gates.push(NOTICE_GATE)
  h.config.planGateSeconds = 0
}

/** What a stopped correction is held to: the run stopped, nothing was spent, and nothing of it stays in the plan checkout. */
const SETTLED_AS_A_STOP: Awaited<ReturnType<typeof settledAs>> = {
  arrived: true,
  startsStopped: true,
  namesTheStop: true,
  namesFailure: false,
  phase: "stopped",
  runFailure: undefined,
  spentCorrections: 0,
  checkoutChanges: "",
  committedCorrection: false,
}

/** How the run settled, in the terms {@link SETTLED_AS_A_STOP} states. */
async function settledAs(h: Harness, stop: SpawnStop, report: string) {
  const checkpoint = await loadCheckpoint(h.root, PLAN_SLUG)
  return {
    arrived: stop.arrived(),
    startsStopped: report.startsWith("stopped"),
    namesTheStop: report.includes(stop.reason.message),
    namesFailure: report.includes("concurrent failure"),
    phase: checkpoint?.phase,
    runFailure: checkpoint?.failureReason,
    spentCorrections: await spentCorrections(h),
    checkoutChanges: (await gitOk(planCheckout(h), ["status", "--porcelain"])).trim(),
    committedCorrection: (await planBranchSubjects(h)).some((subject) =>
      subject.includes("correct the plan tree"),
    ),
  }
}

test.each(STOP_MOMENTS)(
  "a stop arriving %s of a plan gate correction's architect stops the run and spends no correction",
  async (moment) => {
    const { h, stop } = await stoppedRun(
      `spawn-stop-correction-architect-${moment.split(" ")[0]}`,
      { develop: DEVELOP, review: ACCEPT, integrationFix: () => addNotice(h) },
      { spawn: CORRECTION_ARCHITECT_SPAWN, moment },
      failingPlanTier,
    )
    expect(await settledAs(h, stop, await h.run())).toEqual(SETTLED_AS_A_STOP)
    expect(correctionSessions(h, "Architect")).toBe(Number(moment === "after the session exists"))
    expect(correctionSessions(h, "Reviewer")).toBe(0)
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test.each(STOP_MOMENTS)(
  "a stop arriving %s of a plan gate correction's reviewer stops the run, discards the correction and spends none",
  async (moment) => {
    const { h, stop } = await stoppedRun(
      `spawn-stop-correction-reviewer-${moment.split(" ")[0]}`,
      {
        develop: DEVELOP,
        review: ACCEPT,
        integrationFix: () => addNotice(h),
        integration: () => verdictReply("ACCEPT"),
      },
      { spawn: CORRECTION_REVIEWER_SPAWN, moment },
      failingPlanTier,
    )
    expect(await settledAs(h, stop, await h.run())).toEqual(SETTLED_AS_A_STOP)
    expect(correctionSessions(h, "Architect")).toBe(1)
    expect(correctionSessions(h, "Reviewer")).toBe(Number(moment === "after the session exists"))
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test.each(STOP_MOMENTS)(
  "a stop arriving %s of a plan amendment architect stops the run, refunds the escalation and fails no task",
  async (moment) => {
    const { h, stop } = await stoppedRun(
      `spawn-stop-amendment-${moment.split(" ")[0]}`,
      {
        develop: () =>
          planBlockerReport("The criterion contradicts its source", ["Read"], ["bound"]),
        takeover: () => planBlockerReport("The approved bound is too low", ["Measured"], ["5 < 7"]),
      },
      { spawn: AMENDMENT_SPAWN, moment },
    )
    const report = await h.run()
    const checkpoint = await loadCheckpoint(h.root, PLAN_SLUG)
    const task = checkpoint?.tasks["add-math-functions"]
    expect({
      arrived: stop.arrived(),
      startsStopped: report.startsWith("stopped"),
      namesTheStop: report.includes(stop.reason.message),
      namesFailure: report.includes("concurrent failure"),
      phase: checkpoint?.phase,
      runFailure: checkpoint?.failureReason,
      taskFailure: task?.failureReason,
      amendmentAttempts: task?.amendmentAttempts ?? 0,
      recoveries: task?.transientRetries,
      checkoutLeft: task?.checkoutLeft,
      markedFailed: (await gitOk(h.root, ["log", "--all", "--format=%s"])).includes(
        "mark task add-math-functions failed",
      ),
    }).toEqual({
      arrived: true,
      startsStopped: true,
      namesTheStop: true,
      namesFailure: false,
      phase: "stopped",
      runFailure: undefined,
      taskFailure: undefined,
      amendmentAttempts: 0,
      recoveries: 0,
      checkoutLeft: undefined,
      markedFailed: false,
    })
    expect(amendersOf(h.api.created)).toHaveLength(Number(moment === "after the session exists"))
    // The stop reached the amendment architect's spawn: the developer, the consultation and the takeover came first.
    expect(
      createdTitles(h.api)
        .slice(0, AMENDMENT_SPAWN)
        .map((title) => title.split(" · ")[0]),
    ).toEqual([
      "Developer: 0101-add-math-functions",
      "Architect consultation: 0101-add-math-functions",
      "Architect: 0101-add-math-functions — takeover",
    ])
  },
  FACTORY_TEST_TIMEOUT_MS,
)

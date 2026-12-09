/** A stop that reaches a task role's spawn: no session is created for it, and the run settles as stopped, never as failed. */
import { expect, test } from "bun:test"
import { loadCheckpoint } from "@makina/core/checkpoint.ts"
import { gitOk } from "@makina/core/git.ts"
import { failedReport } from "@makina/core/test/developerReport.ts"
import { savedTask, TASK_FILE, VIABLE } from "./factoryE2eConsultation.ts"
import { FACTORY_TEST_TIMEOUT_MS, registerFactoryE2eHooks } from "./factoryE2eFixtures.ts"
import { type Harness, harness } from "./factoryE2eHarness.ts"
import { ACCEPT, DEVELOP, devWork } from "./factoryE2eScripts.ts"
import {
  createdTitles,
  type SpawnStop,
  STOP_MOMENTS,
  type StopMoment,
  stopAtSpawn,
} from "./spawnSignalFixture.ts"

registerFactoryE2eHooks()

const PLAN = "0001-add-math-module"
const TASK_ID = "add-math-functions"

/** A harness whose run signal `stopAtSpawn` aborts during the `spawn`-th role spawn. */
async function stoppedRun(
  name: string,
  script: Parameters<typeof harness>[2],
  at: { spawn: number; moment: StopMoment },
): Promise<{ h: Harness; stop: SpawnStop }> {
  const controller = new AbortController()
  const h = await harness(name, "true", script, { signal: controller.signal })
  return { h, stop: stopAtSpawn(h.api, controller, at) }
}

/** What a stopped run is held to: it settled as a stop and the task spent nothing and recorded no failure. */
const SETTLED_AS_A_STOP: Awaited<ReturnType<typeof settledAs>> = {
  arrived: true,
  startsStopped: true,
  namesTheStop: true,
  namesFailure: false,
  phase: "stopped",
  runFailure: undefined,
  taskFailure: undefined,
  developerFailures: 0,
  recoveries: 0,
  reviewAttempts: 0,
  gateCorrections: 0,
  tookOver: false,
  checkoutLeft: undefined,
  markedFailed: false,
}

/** How the run settled, in the terms {@link SETTLED_AS_A_STOP} states. */
async function settledAs(h: Harness, stop: SpawnStop, report: string) {
  const checkpoint = await loadCheckpoint(h.root, PLAN)
  const task = checkpoint?.tasks[TASK_ID]
  return {
    arrived: stop.arrived(),
    startsStopped: report.startsWith("stopped safely:"),
    namesTheStop: report.includes(stop.reason.message),
    namesFailure: report.includes("concurrent failure"),
    phase: checkpoint?.phase,
    runFailure: checkpoint?.failureReason,
    taskFailure: task?.failureReason,
    developerFailures: task?.developerFailureCount ?? 0,
    recoveries: task?.transientRetries,
    reviewAttempts: task?.reviewAttempts,
    gateCorrections: task?.gateCorrections ?? 0,
    tookOver: task?.architectTakenOver ?? false,
    checkoutLeft: task?.checkoutLeft,
    markedFailed: (await gitOk(h.root, ["log", "--all", "--format=%s"])).includes(
      "mark task add-math-functions failed",
    ),
  }
}

test.each(STOP_MOMENTS)(
  "a stop arriving %s of an implementation worker settles the run as stopped, with no failure, retry or session recovery",
  async (moment) => {
    const { h, stop } = await stoppedRun(
      `spawn-stop-worker-${moment.split(" ")[0]}`,
      { develop: DEVELOP, review: ACCEPT },
      { spawn: 0, moment },
    )
    const report = await h.run()
    expect(await settledAs(h, stop, report)).toEqual(SETTLED_AS_A_STOP)
    const task = await savedTask(h)
    expect(task?.stage).toBe("develop")
    expect(task?.developerFailures ?? []).toEqual([])
    // The worker exists only when the stop came after its session did, and a worker that exists is finished.
    const workers = Number(moment === "after the session exists")
    expect(createdTitles(h.api)).toHaveLength(workers)
    expect(new Set(h.api.interrupted).size).toBe(workers)
    expect(h.api.prompts.some((text) => text.includes("You are the factory developer"))).toBe(false)
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test.each(STOP_MOMENTS)(
  "a stop arriving %s of a task reviewer settles the run as stopped and keeps the task's review budget",
  async (moment) => {
    const { h, stop } = await stoppedRun(
      `spawn-stop-reviewer-${moment.split(" ")[0]}`,
      { develop: DEVELOP, review: ACCEPT },
      { spawn: 1, moment },
    )
    const report = await h.run()
    expect(await settledAs(h, stop, report)).toEqual(SETTLED_AS_A_STOP)
    const task = await savedTask(h)
    expect(task?.stage).toBe("review")
    expect(task?.landingOid).toBeUndefined()
    const titles = createdTitles(h.api)
    expect(titles.filter((title) => title.startsWith("Reviewer:"))).toHaveLength(
      Number(moment === "after the session exists"),
    )
    expect(h.api.prompts.some((text) => text.includes("You are the factory reviewer"))).toBe(false)
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test.each(STOP_MOMENTS)(
  "a stop arriving %s of a failure consultation settles the run as stopped and spends no consultation or takeover",
  async (moment) => {
    const { h, stop } = await stoppedRun(
      `spawn-stop-consultation-${moment.split(" ")[0]}`,
      {
        develop: ({ task: file, prompt }) => {
          if (file === TASK_FILE) {
            return failedReport(
              "The accumulator cannot hold the input",
              ["Wrote one"],
              ["overflow"],
            )
          }
          return devWork(prompt)
        },
        architect: () => VIABLE,
        review: ACCEPT,
      },
      { spawn: 1, moment },
    )
    const report = await h.run()
    expect(await settledAs(h, stop, report)).toEqual(SETTLED_AS_A_STOP)
    const task = await savedTask(h)
    expect(task?.consultations ?? 0).toBe(0)
    expect(task?.architectTakenOver ?? false).toBe(false)
    const titles = createdTitles(h.api)
    expect(titles.filter((title) => title.startsWith("Architect consultation:"))).toHaveLength(
      Number(moment === "after the session exists"),
    )
    expect(titles.filter((title) => title.startsWith("Architect: "))).toEqual([])
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "a signal that is never aborted changes nothing: every role of the run gets its session",
  async () => {
    const controller = new AbortController()
    const h = await harness(
      "spawn-stop-never",
      "true",
      { develop: DEVELOP, review: ACCEPT },
      { signal: controller.signal },
    )
    expect(await h.run()).toStartWith("completed:")
    const titles = createdTitles(h.api)
    expect(titles.filter((title) => title.startsWith("Developer:"))).toHaveLength(1)
    expect(titles.filter((title) => title.startsWith("Reviewer:"))).toHaveLength(1)
    expect(controller.signal.aborted).toBe(false)
  },
  FACTORY_TEST_TIMEOUT_MS,
)

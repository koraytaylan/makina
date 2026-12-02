/** Stages the host drives itself: the advance loop, its model check and the failure history its roles read. */
import { expect, test } from "bun:test"
import type { TaskCheckpoint } from "@makina/core/checkpointTypes.ts"
import { parseFactoryConfig } from "@makina/core/config.ts"
import { configuredModelIssue } from "@makina/core/feasibilityModels.ts"
import type { TaskDriver, TaskProgress } from "@makina/core/taskDriveTypes.ts"
import { failureHistoryPacket, MAX_FAILURE_HISTORY_ENTRIES } from "@makina/core/taskRunState.ts"
import { driveHostStages } from "@makina/core/taskStages.ts"
import { neutralView } from "./neutralSession.ts"

const RETIRED_MODEL = "test/orchestrator-model"
const PROGRESS: TaskProgress = { stage: "develop", done: false, evidence: "next" }
const LANDED = {
  stage: "done",
  done: true,
  evidence: "landed",
  outcome: { ok: true, detail: "landed" },
} satisfies TaskProgress

/** A driver that answers each advance with the next of `steps`, recording the signal it was given. */
function scriptedDriver(steps: readonly TaskProgress[]) {
  const calls: AbortSignal[] = []
  const driver: TaskDriver = {
    initial: PROGRESS,
    advance: (signal) => {
      calls.push(signal)
      const step = steps[calls.length - 1]
      if (!step) {
        return Promise.reject(new Error("the host advanced past the terminal outcome"))
      }
      return Promise.resolve(step)
    },
  }
  return { driver, calls }
}

test("the host loop advances until the driver's verified outcome", async () => {
  const { driver, calls } = scriptedDriver([PROGRESS, PROGRESS, LANDED])
  const { signal } = new AbortController()
  expect(await driveHostStages(driver, signal)).toEqual({ outcome: LANDED.outcome })
  expect(calls).toEqual([signal, signal, signal])
})

test("a terminal stage with no verified outcome is refused, never advanced again", async () => {
  const { driver, calls } = scriptedDriver([{ stage: "failed", done: true, evidence: "claimed" }])
  await expect(driveHostStages(driver, new AbortController().signal)).rejects.toThrow(
    "refused: host stages ended at failed with no verified outcome",
  )
  expect(calls).toHaveLength(1)
})

test("a stop the driver throws rejects the loop with no further stage", async () => {
  const controller = new AbortController()
  const stop = new Error("stop requested")
  let advances = 0
  const driver: TaskDriver = {
    initial: PROGRESS,
    advance: (signal) => {
      advances += 1
      controller.abort(stop)
      return Promise.reject(signal.reason)
    },
  }
  await expect(driveHostStages(driver, controller.signal)).rejects.toBe(stop)
  expect(advances).toBe(1)
})

test("a configured model check never looks up a retired orchestrator model", async () => {
  const config = parseFactoryConfig(`[models]\norchestrator = "${RETIRED_MODEL}"\n`)
  const { modelGrammar: grammar } = neutralView({} as never)
  const lookups: string[] = []
  const options = {
    grammar,
    modelExists: (model: string) => {
      lookups.push(model)
      return Promise.resolve(false)
    },
  }
  expect(await configuredModelIssue("/repo", config, options)).toBeUndefined()
  expect(lookups).toEqual([])
})

test("the failure history quotes each worker's report and never an old checkpoint's orchestrator instructions", () => {
  const failure = { stage: "gate", report: "report", evidence: "evidence" } as const
  const history = (kept: object) =>
    ({ developerFailures: [{ ...failure, ...kept }] }) as unknown as TaskCheckpoint
  const packet = failureHistoryPacket(history({}))
  expect(packet).toContain("## Failure 1 (gate)\nWorker report and diagnosis:\nreport\n")
  expect(packet).not.toContain("Orchestrator instructions")
  expect(failureHistoryPacket(history({ instructions: "focus" }))).toBe(packet)
})

test("the failure history quotes only the newest failures under their own numbers and counts the older", () => {
  const older = 2
  const developerFailures = Array.from(
    { length: MAX_FAILURE_HISTORY_ENTRIES + older },
    (_, index) => ({ stage: "gate", report: `report ${index + 1}`, evidence: "evidence" }),
  )
  const packet = failureHistoryPacket({ developerFailures } as unknown as TaskCheckpoint)
  expect(packet).toContain("2 earlier failures of this task are not quoted")
  expect(packet).not.toContain("report 2\n")
  expect(packet).toContain(
    `## Failure ${older + 1} (gate)\nWorker report and diagnosis:\nreport 3\n`,
  )
  expect(packet).toContain(`## Failure ${MAX_FAILURE_HISTORY_ENTRIES + older} (gate)`)
})

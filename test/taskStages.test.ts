/** Stages a host drives itself: the advance loop, its model check and the role packets it leaves out the orchestrator of. */
import { expect, test } from "bun:test"
import type { TaskCheckpoint } from "../src/checkpointTypes.ts"
import { parseFactoryConfig } from "../src/config.ts"
import { configuredModelIssue } from "../src/feasibilityModels.ts"
import type { TaskDriver, TaskProgress } from "../src/taskOrchestratorTypes.ts"
import { failureHistoryPacket, focusedPacket } from "../src/taskRunState.ts"
import { driveHostStages } from "../src/taskStages.ts"
import { neutralView } from "./neutralSession.ts"

const ORCHESTRATOR_MODEL = "test/orchestrator-model"
const PROGRESS: TaskProgress = { stage: "develop", done: false, evidence: "next" }
const LANDED = {
  stage: "done",
  done: true,
  evidence: "landed",
  outcome: { ok: true, detail: "landed" },
} satisfies TaskProgress

/** A driver that answers each advance with the next of `steps`, recording what it was given. */
function scriptedDriver(steps: readonly TaskProgress[]) {
  const calls: Array<{ instructions: string; signal: AbortSignal }> = []
  const driver: TaskDriver = {
    initial: PROGRESS,
    advance: (instructions, signal) => {
      calls.push({ instructions, signal })
      const step = steps[calls.length - 1]
      if (!step) {
        return Promise.reject(new Error("the host advanced past the terminal outcome"))
      }
      return Promise.resolve(step)
    },
  }
  return { driver, calls }
}

test("the host loop advances with no instructions until the driver's verified outcome", async () => {
  const { driver, calls } = scriptedDriver([PROGRESS, PROGRESS, LANDED])
  const { signal } = new AbortController()
  expect(await driveHostStages(driver, signal)).toEqual({ outcome: LANDED.outcome, summary: "" })
  expect(calls.map((call) => call.instructions)).toEqual(["", "", ""])
  expect(calls.every((call) => call.signal === signal)).toBe(true)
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
    advance: (_instructions, signal) => {
      advances += 1
      controller.abort(stop)
      return Promise.reject(signal.reason)
    },
  }
  await expect(driveHostStages(driver, controller.signal)).rejects.toBe(stop)
  expect(advances).toBe(1)
})

test("a configured model check names no orchestrator on a host that drives its stages", async () => {
  const config = parseFactoryConfig(`[models]\norchestrator = "${ORCHESTRATOR_MODEL}"\n`)
  const { modelGrammar: grammar } = neutralView({} as never)
  const lookups: string[] = []
  const options = {
    grammar,
    modelExists: (model: string) => {
      lookups.push(model)
      return Promise.resolve(false)
    },
  }
  expect(await configuredModelIssue("/repo", config, options)).toContain("orchestrator")
  expect(lookups).toEqual([ORCHESTRATOR_MODEL])
  lookups.length = 0
  expect(
    await configuredModelIssue("/repo", config, { ...options, drivesStages: true }),
  ).toBeUndefined()
  expect(lookups).toEqual([])
})

test("a role packet names no orchestrator on a host that drives its stages, and is unchanged otherwise", () => {
  expect(focusedPacket({ drivesStages: true }, "packet", "")).toBe("packet")
  expect(focusedPacket({}, "packet", "")).toStartWith(
    "packet\n\n# Task orchestrator instructions\n",
  )
  const failure = { stage: "gate", report: "report", evidence: "evidence" } as const
  const history = (instructions: string) =>
    ({ developerFailures: [{ ...failure, instructions }] }) as unknown as TaskCheckpoint
  const driven = failureHistoryPacket(history(""), { drivesStages: true })
  expect(driven).toContain("## Failure 1 (gate)\nWorker report and diagnosis:\nreport\n")
  expect(driven).not.toContain("Orchestrator instructions")
  // The conflict path records the host's own direction, which no orchestrator gave.
  expect(failureHistoryPacket(history("Resolve conflicts in a.ts"), { drivesStages: true })).toBe(
    driven,
  )
  expect(failureHistoryPacket(history("focus"), {})).toContain(
    "Orchestrator instructions:\nfocus\n",
  )
  expect(failureHistoryPacket(history(""), {})).toContain(
    "Orchestrator instructions:\n\nWorker report and diagnosis:\n",
  )
})

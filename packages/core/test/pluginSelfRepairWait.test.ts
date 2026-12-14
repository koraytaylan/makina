/** The wait before an automatic repair attempt, shown on the plan's repair card while it lasts. */
import { expect, test } from "bun:test"
import type { TaskCardEvent } from "../src/factoryTypes.ts"
import { PluginLifetime } from "../src/pluginLifetime.ts"
import { repairFailedRun } from "../src/pluginSelfRepair.ts"
import { formatDuration } from "../src/progress.ts"
import { REPAIR_WAIT_STAGE } from "../src/repairCard.ts"
import { SELF_REPAIR_BACKOFF_MS } from "../src/selfRepair.ts"
import { REPAIR_CARD } from "../src/taskStages.ts"
import { scratchDirectories } from "./execution.ts"
import { BLOCKER, dependencies, SLUG, supervisionOf } from "./pluginSelfRepairFixture.ts"
import { pollUntil, within } from "./timing.ts"

const scratch = scratchDirectories("makina-self-repair-wait-")

/** The supervision of a repair whose first attempt is rejected, so the loop waits before its second; it ends once `lifetime` does. */
function waitingBeforeSecondAttempt(root: string, onTaskStage?: (event: TaskCardEvent) => void) {
  const lifetime = new PluginLifetime()
  let repairs = 0
  const supervision = supervisionOf(lifetime, () => {
    repairs += 1
    return Promise.reject(new Error("the repair was rejected"))
  })
  const ending = repairFailedRun({ ...dependencies(root), onTaskStage }, BLOCKER, supervision, {
    prior: 0,
  })
  return { lifetime, ending, repairs: () => repairs }
}

test("the wait before the second automatic repair attempt shows on the plan's repair card while it lasts, and an unload ends it", async () => {
  const root = await scratch()
  const events: TaskCardEvent[] = []
  const waiting = waitingBeforeSecondAttempt(root, (event) => events.push(event))
  expect(await pollUntil(() => events.length > 0, { attempts: 100, intervalMs: 20 })).toBe(true)
  expect(events).toEqual([
    {
      root,
      plan: SLUG,
      task: REPAIR_CARD,
      stage: REPAIR_WAIT_STAGE,
      at: expect.any(Number),
      note: `waits ${formatDuration(SELF_REPAIR_BACKOFF_MS)} before attempt 2`,
      model: undefined,
    },
  ])
  expect(waiting.repairs()).toBe(1)
  waiting.lifetime.end()
  expect(await within(waiting.ending, "the repair's end")).toEqual({ kind: "unloaded" })
  expect(waiting.repairs()).toBe(1)
  expect(events.at(-1)).toMatchObject({
    root,
    plan: SLUG,
    task: REPAIR_CARD,
    stage: "stopped",
  })
})

test("a stage listener that throws on the wait report neither fails nor ends the repair", async () => {
  const root = await scratch()
  const logs: string[] = []
  const lifetime = new PluginLifetime()
  const supervision = supervisionOf(lifetime, () => Promise.reject(new Error("rejected")))
  const reported: string[] = []
  const ending = repairFailedRun(
    {
      ...dependencies(root),
      log: (line) => logs.push(line),
      onTaskStage: () => {
        reported.push("report")
        throw new Error("the listener is gone")
      },
    },
    BLOCKER,
    supervision,
    { prior: 0 },
  )
  expect(await pollUntil(() => reported.length > 0, { attempts: 100, intervalMs: 20 })).toBe(true)
  expect(logs.some((line) => line.includes("the listener is gone"))).toBe(true)
  lifetime.end()
  expect(await within(ending, "the repair's end")).toEqual({ kind: "unloaded" })
})

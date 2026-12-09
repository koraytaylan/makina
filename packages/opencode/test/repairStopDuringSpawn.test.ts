/** A stop that reaches a repair worker's spawn: no session is created for it, and the repair is stopped, never failed. */
import { expect, test } from "bun:test"
import { parseFactoryConfig } from "@makina/core/config.ts"
import { RepairDriver } from "@makina/core/repairDriver.ts"
import type { SessionApi } from "@makina/core/sessions.ts"
import { completeReport } from "@makina/core/test/developerReport.ts"
import { scratchDirectories } from "@makina/core/test/execution.ts"
import { seededRepairRepository } from "./repairHarness.ts"
import { repairSessionHarness } from "./repairSessionHarness.ts"
import { CREATING_NOTICE, STOP_MOMENTS, type StopMoment } from "./spawnSignalFixture.ts"

const scratch = scratchDirectories("makina-repair-spawn-stop-")

/** The conversation the repair's workers are spawned under. */
const PARENT = "conversation"

/** The `spawn`-th worker of the repair, counted from zero: the architect first, then its reviewer. */
const ARCHITECT_SPAWN = 0
const REVIEWER_SPAWN = 1

/** A repair over `sessions` whose `controller` aborts at `at`, and what the test reads of the stop. */
function stoppedRepair(
  root: string,
  sessions: ReturnType<typeof repairSessionHarness>,
  controller: AbortController,
  at: { spawn: number; moment: StopMoment },
): { repair: RepairDriver; reason: Error; arrived: () => boolean } {
  const reason = new Error("the repair was stopped during a worker spawn")
  let armed = false
  let stopped = false
  const stop = (): void => {
    stopped = true
    controller.abort(reason)
  }
  const { synthetic, get, create } = sessions.api
  const api = {
    ...sessions.api,
    environment: () => Promise.resolve(),
    clearEnvironment: () => Promise.resolve(),
    synthetic: (input, options) => {
      if (input.description === CREATING_NOTICE && sessions.sessions.size === at.spawn) {
        armed = true
      }
      return synthetic?.(input, options) ?? Promise.resolve()
    },
    get: (input, options) => {
      if (
        at.moment === "before the session exists" &&
        armed &&
        !stopped &&
        input.sessionID === PARENT
      ) {
        stop()
      }
      return get(input, options)
    },
    create: async (input, options) => {
      const made = await create(input, options)
      if (at.moment === "after the session exists" && armed && !stopped) {
        stop()
      }
      return made
    },
  } satisfies Partial<SessionApi> & Record<string, unknown>
  const repair = new RepairDriver({
    api: api as unknown as SessionApi,
    root,
    parentId: PARENT,
    brief: "Repair the targeted plan",
    config: parseFactoryConfig(""),
    models: { architect: "test/main#high" },
    turns: { retries: 0, backoffMs: 0 },
    requiredTargets: [],
  })
  return { repair, reason, arrived: () => stopped }
}

test.each(STOP_MOMENTS)(
  "a stop arriving %s of a repair's architect is the repair's stop, not a failed pass",
  async (moment) => {
    const { root } = await seededRepairRepository(scratch)
    const sessions = repairSessionHarness(root)
    sessions.setWorker(() => Promise.resolve(completeReport("Repair complete")))
    const controller = new AbortController()
    const { repair, reason, arrived } = stoppedRepair(root, sessions, controller, {
      spawn: ARCHITECT_SPAWN,
      moment,
    })
    try {
      await expect(repair.advance(controller.signal)).rejects.toBe(reason)
      expect(arrived()).toBe(true)
      expect(sessions.create).toHaveBeenCalledTimes(Number(moment === "after the session exists"))
      expect(sessions.prompt).not.toHaveBeenCalled()
      expect(repair.endedOn).toBeUndefined()
      expect(repair.holdsWorker("repair-role-1")).toBe(false)
    } finally {
      await repair.dispose()
    }
  },
)

test.each(STOP_MOMENTS)(
  "a stop arriving %s of a repair's reviewer is the repair's stop, not a failed review",
  async (moment) => {
    const { root } = await seededRepairRepository(scratch)
    const sessions = repairSessionHarness(root)
    sessions.setWorker(() => Promise.resolve(completeReport("Repair complete")))
    const controller = new AbortController()
    const { repair, reason, arrived } = stoppedRepair(root, sessions, controller, {
      spawn: REVIEWER_SPAWN,
      moment,
    })
    try {
      expect(await repair.advance(controller.signal)).toMatchObject({
        stage: "review",
        done: false,
      })
      await expect(repair.advance(controller.signal)).rejects.toBe(reason)
      expect(arrived()).toBe(true)
      expect(sessions.create).toHaveBeenCalledTimes(
        1 + Number(moment === "after the session exists"),
      )
      expect(repair.endedOn).toBeUndefined()
    } finally {
      await repair.dispose()
    }
  },
)

test("a repair whose signal is never aborted spawns its architect and reviewer", async () => {
  const { root } = await seededRepairRepository(scratch)
  const sessions = repairSessionHarness(root)
  sessions.setWorker(() => Promise.resolve(completeReport("Repair complete")))
  const controller = new AbortController()
  const { repair, arrived } = stoppedRepair(root, sessions, controller, {
    spawn: Number.MAX_SAFE_INTEGER,
    moment: "before the session exists",
  })
  try {
    expect(await repair.advance(controller.signal)).toMatchObject({ stage: "review" })
    await repair.advance(controller.signal)
    expect(arrived()).toBe(false)
    expect(sessions.create).toHaveBeenCalledTimes(2)
  } finally {
    await repair.dispose()
  }
})

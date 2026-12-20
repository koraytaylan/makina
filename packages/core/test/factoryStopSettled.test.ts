import { expect, test } from "bun:test"
import { loadCheckpoint, saveCheckpoint } from "../src/checkpoint.ts"
import type { Checkpoint } from "../src/checkpointTypes.ts"
import type { DeliveryRecord } from "../src/deliveryRecord.ts"
import { persistFailure, persistStop } from "../src/factoryStop.ts"
import type { FactoryDeps } from "../src/factoryTypes.ts"
import type { Plan } from "../src/types.ts"
import { baseCheckpoint, COMMIT_OID_LENGTH } from "./checkpointFixtures.ts"
import { scratchDirectories } from "./execution.ts"

const scratch = scratchDirectories("makina-stop-settled-")

const DELIVERY: DeliveryRecord = {
  forge: "github",
  number: 7,
  url: "https://github.com/acme/widgets/pull/7",
  branch: "plan/0001-a",
  head: "a".repeat(COMMIT_OID_LENGTH),
  rounds: 0,
}

/** A saved checkpoint in `phase`, the deps of a run its owner stopped, and the run's log. */
async function settledRun(phase: Checkpoint["phase"]) {
  const root = await scratch()
  const checkpoint = baseCheckpoint(root, { phase, delivery: DELIVERY })
  await saveCheckpoint(root, checkpoint)
  const logs: string[] = []
  const controller = new AbortController()
  controller.abort(new Error("plugin unloaded"))
  const deps = {
    root,
    plan: { slug: checkpoint.slug } as Plan,
    log: (line: string) => logs.push(line),
    signal: controller.signal,
  } as unknown as FactoryDeps
  return {
    root,
    checkpoint,
    deps,
    logs,
    saved: JSON.stringify(await loadCheckpoint(root, checkpoint.slug)),
  }
}

for (const phase of ["review", "landed"] as const) {
  test(`a stop of the run leaves a ${phase} checkpoint and its delivery record as they were`, async () => {
    const run = await settledRun(phase)
    const cause = await persistStop(run.deps, run.checkpoint)
    expect(cause).toBe("interrupted: plugin unloaded")
    expect(run.checkpoint.phase).toBe(phase)
    expect(run.checkpoint.stopReason).toBeUndefined()
    expect(JSON.stringify(await loadCheckpoint(run.root, run.checkpoint.slug))).toBe(run.saved)
    expect(run.logs).toEqual([
      `the run's stop (interrupted: plugin unloaded) left its ${phase} checkpoint as it was`,
    ])
  })

  test(`a failure of the run leaves a ${phase} checkpoint and its delivery record as they were`, async () => {
    const run = await settledRun(phase)
    expect(
      await persistFailure(run.deps, run.checkpoint, "push failed", { evidence: "output" }),
    ).toBe("push failed")
    expect([run.checkpoint.phase, run.checkpoint.failureReason, run.checkpoint.delivery]).toEqual([
      phase,
      undefined,
      DELIVERY,
    ])
    expect(JSON.stringify(await loadCheckpoint(run.root, run.checkpoint.slug))).toBe(run.saved)
  })
}

test("a stop of a running run is still recorded as stopped", async () => {
  const run = await settledRun("running")
  await persistStop(run.deps, run.checkpoint)
  expect((await loadCheckpoint(run.root, run.checkpoint.slug))?.phase).toBe("stopped")
})

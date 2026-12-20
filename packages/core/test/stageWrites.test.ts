import { expect, spyOn, test } from "bun:test"
import type { TaskCardEvent, TaskStageEvent } from "../src/factoryTypes.ts"
import {
  MAX_STAGE_BATCH,
  readStageRecord,
  recordedStage,
  type StageRecord,
  stageRecorder,
} from "../src/stageRecord.ts"
import { MAX_TASK_LOG_LINES } from "../src/taskLog.ts"
import { scratchDirectories } from "./execution.ts"
import { required } from "./required.ts"
import { within } from "./timing.ts"

const scratch = scratchDirectories("makina-stage-writes-")
const PLAN = "0001-reload"

function eventFor(root: string): TaskStageEvent {
  return { root, plan: PLAN, task: "widget", stage: "queued", at: 0 }
}

test("a burst publishes one snapshot with the same cards, agents and recent events as individual updates", async () => {
  const root = await scratch()
  const files = await import("../src/fsPath.ts")
  const writes = spyOn(files, "writeFileAtomic")
  const errors: string[] = []
  const record = stageRecorder((message) => errors.push(message))
  const first = eventFor(root)
  const gate = { ...first, stage: "gate", at: 1 }
  const events: TaskCardEvent[] = [
    first,
    gate,
    { ...gate, agent: { kind: "gate", id: "build", role: "build", state: "running", at: gate.at } },
    ...Array.from(
      { length: MAX_TASK_LOG_LINES },
      (_, index): TaskStageEvent => ({
        ...gate,
        at: gate.at + index,
        logKind: "output",
        note: String(index),
      }),
    ),
    { ...first, stage: "done", at: gate.at + MAX_TASK_LOG_LINES },
  ]
  try {
    for (const event of events) {
      record(event)
    }
    await within(record.drain(), "stage burst to drain")
    expect(writes).toHaveBeenCalledTimes(1)
    const expected = events.reduce<StageRecord>(recordedStage, { cards: {}, recent: [] })
    expect(await readStageRecord(root, PLAN)).toEqual({ ...expected, writer: expect.any(Object) })
    expect(errors).toEqual([])
  } finally {
    writes.mockRestore()
  }
})

test("a reload preserves stage order even while the predecessor is publishing its last event", async () => {
  const root = await scratch()
  const files = await import("../src/fsPath.ts")
  const publish = files.writeFileAtomic
  const started = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const writes = spyOn(files, "writeFileAtomic").mockImplementationOnce(async (...args) => {
    started.resolve()
    await release.promise
    return publish(...args)
  })
  const errors: string[] = []
  const listener = () => stageRecorder((message) => errors.push(message))
  const previous = listener()
  const next = listener()
  try {
    previous(eventFor(root))
    await within(started.promise, "old writer to reach publication")
    next({ ...eventFor(root), stage: "develop", at: 1 })
    release.resolve()
    await within(Promise.all([previous.drain(), next.drain()]), "both writers to drain")
    const record = required(await readStageRecord(root, PLAN), "stage record")
    expect(record.recent.map((event) => event.stage)).toEqual(["queued", "develop"])
    expect(record.cards.widget.stage).toBe("develop")
    expect(errors).toEqual([])
  } finally {
    release.resolve()
    writes.mockRestore()
  }
})

test("a failed full batch reports the error and the next batch can publish", async () => {
  const root = await scratch()
  const files = await import("../src/fsPath.ts")
  const writes = spyOn(files, "writeFileAtomic").mockRejectedValueOnce(new Error("disk full"))
  const errors: string[] = []
  const record = stageRecorder((message) => errors.push(message))
  const event = eventFor(root)
  try {
    for (let at = 0; at < MAX_STAGE_BATCH; at += 1) {
      record({ ...event, at })
    }
    record({ ...event, stage: "done", at: MAX_STAGE_BATCH })
    await within(record.drain(), "next stage batch to drain")
    expect(errors).toEqual([`makina could not record a stage of ${PLAN}: disk full`])
    expect(writes).toHaveBeenCalledTimes(2)
    const saved = required(await readStageRecord(root, PLAN), "stage record")
    expect(saved.recent.map((entry) => entry.stage)).toEqual(["done"])
  } finally {
    writes.mockRestore()
  }
})

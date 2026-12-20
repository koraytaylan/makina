import { expect, spyOn, test } from "bun:test"
import type { TaskStageEvent } from "../src/factoryTypes.ts"
import { readStageRecord, stageRecorder } from "../src/stageRecord.ts"
import { scratchDirectories } from "./execution.ts"
import { within } from "./timing.ts"

const scratch = scratchDirectories("makina-stage-writes-")
const PLAN = "0001-reload"

function eventFor(root: string): TaskStageEvent {
  return { root, plan: PLAN, task: "widget", stage: "queued", at: 0 }
}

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
    const record = await readStageRecord(root, PLAN)
    expect(record?.recent.map((event) => event.stage)).toEqual(["queued", "develop"])
    expect(record?.cards.widget?.stage).toBe("develop")
    expect(errors).toEqual([])
  } finally {
    release.resolve()
    writes.mockRestore()
  }
})

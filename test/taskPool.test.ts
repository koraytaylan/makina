import { expect, test } from "bun:test"
import { createTaskPool } from "../src/taskPool.ts"
import type { Checkpoint, Plan, Task, TaskCheckpoint, TaskStatus } from "../src/types.ts"

function task(id: string, status: TaskStatus, gated = false): Task {
  return {
    file: `0101-${id}`,
    id,
    title: id,
    workstream: "0001",
    kind: "task",
    dependsOn: [],
    gated,
    touches: [],
    status,
    mergedAs: "",
    body: "",
    doneWhen: "the task is done",
  }
}

function pool(tasks: Task[], stages: Record<string, TaskCheckpoint["stage"]>) {
  const plan = { slug: "0001-pool", tasks } as unknown as Plan
  const checkpoint = {
    tasks: Object.fromEntries(Object.entries(stages).map(([id, stage]) => [id, { stage }])),
  } as unknown as Checkpoint
  return () => createTaskPool(plan, checkpoint)
}

test("a checkpoint claiming a task done that its plan record does not mark done is refused", () => {
  const create = pool([task("landed", "done"), task("claimed", "in_progress")], {
    landed: "done",
    claimed: "done",
  })
  expect(create).toThrow("refused: task claimed checkpoint says done but its plan record does not")
})

test("failed tasks are queued again while done and gated tasks stay out of the queue", () => {
  const state = pool(
    [
      task("landed", "done"),
      task("retry", "failed"),
      task("fresh", "todo"),
      task("legacy", "todo", true),
    ],
    { landed: "done", retry: "failed" },
  )()
  expect(state.queue.map((entry) => entry.id)).toEqual(["retry", "fresh"])
  expect(state.runnable.map((entry) => entry.id)).toEqual(["landed", "retry", "fresh"])
  expect(state.skipped).toEqual(["legacy"])
  expect(state.statuses.get("retry")).toBe("todo")
  expect(state.statuses.get("landed")).toBe("done")
  expect(state).toMatchObject({ failed: [], active: 0, wakeups: [] })
})

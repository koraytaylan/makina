import { expect, test } from "bun:test"
import { noop } from "../src/noop.ts"
import {
  MAX_PENDING_OUTCOMES,
  scheduleMilestone,
  workerMilestones,
} from "../src/workerMilestones.ts"
import { within } from "./timing.ts"

test("a slow chat keeps the latest progress for each task in submission order and stops progress after its outcome", async () => {
  await using notices = workerMilestones(undefined, noop)
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const delivered = Promise.withResolvers<void>()
  const seen: string[] = []
  const post = (task: string, note: string) =>
    notices.during(task, () =>
      scheduleMilestone("chat", () => {
        seen.push(note)
        if (note === "start") {
          entered.resolve()
          return release.promise
        }
        if (note === "new") {
          delivered.resolve()
        }
        return Promise.resolve()
      }),
    )
  await post("a", "start")
  await within(entered.promise, "chat to begin delivery")
  await post("a", "old")
  await post("b", "other task")
  await post("a", "new")
  release.resolve()
  await within(delivered.promise, "latest pending progress")
  await notices.during("a", async () => {
    await scheduleMilestone({ id: "chat", outcome: true }, () => {
      seen.push("outcome")
      return Promise.resolve()
    })
    await scheduleMilestone("chat", () => {
      seen.push("late callback")
      return Promise.resolve()
    })
  })
  expect(seen).toEqual(["start", "other task", "new", "outcome"])
})

test("each worker beyond the outcome cap waits for its own earlier delivery and a stop releases the remaining workers", async () => {
  const stop = new AbortController()
  await using notices = workerMilestones(stop.signal, noop)
  const holds = Array.from({ length: MAX_PENDING_OUTCOMES + 2 }, () =>
    Promise.withResolvers<void>(),
  )
  const admitted = new Set<number>()
  const posts = holds.map((hold, index) =>
    notices
      .during(String(index), () =>
        scheduleMilestone({ id: "chat", outcome: true }, () => hold.promise),
      )
      .then(() => admitted.add(index)),
  )
  try {
    await within(Promise.all(posts.slice(0, MAX_PENDING_OUTCOMES)), "bounded admissions")
    expect(admitted.size).toBe(MAX_PENDING_OUTCOMES)
    holds[0]?.resolve()
    await within(Promise.all(posts.slice(0, MAX_PENDING_OUTCOMES + 1)), "first waiting worker")
    expect(admitted.has(MAX_PENDING_OUTCOMES + 1)).toBe(false)
    stop.abort()
    await within(Promise.all(posts), "remaining worker released on stop")
  } finally {
    for (const hold of holds) {
      hold.resolve()
    }
    await within(Promise.all(posts), "all workers admitted")
  }
})

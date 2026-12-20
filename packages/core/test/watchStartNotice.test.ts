import { expect, spyOn, test } from "bun:test"
import { watchStep } from "../src/watchPass.ts"
import { seedPermissionPlan } from "./dashboardFixtures.ts"
import { initTestRepository, scratchDirectories } from "./execution.ts"
import { within } from "./timing.ts"
import { watchSessionFixture } from "./watchSessionFixture.ts"

const scratch = scratchDirectories("makina-watch-start-")

test("the watch admits a plan while its start notice is pending and reports delivery failure separately", async () => {
  const root = await scratch()
  await initTestRepository(root)
  await seedPermissionPlan(root)
  const session = watchSessionFixture(root)
  const delivery = Promise.withResolvers<void>()
  const admitted = Promise.withResolvers<void>()
  const logs: string[] = []
  const notice = spyOn(session.notify, "notice").mockReturnValueOnce(delivery.promise)
  const start = spyOn(session.ports, "start").mockImplementation(() => {
    admitted.resolve()
    return Promise.resolve({
      result: { content: "started", started: true },
      settled: Promise.resolve("unfinished"),
    })
  })
  const watch = {
    ...session,
    log: (text: string) => logs.push(text),
    mode: { ...session, start, stop: session.control.signal },
  }
  const step = watchStep(watch)
  try {
    await within(admitted.promise, "admission before notice delivery")
    expect(notice.mock.calls[0]?.[0]).toContain("implementing 0001-partial")
  } finally {
    delivery.reject(new Error("chat unavailable"))
    await within(step, "watch pass")
  }
  expect(await step).toEqual({ kind: "next" })
  expect([...watch.attempted]).toEqual(["0001-partial"])
  expect(logs.join("\n")).toContain("chat unavailable")
})

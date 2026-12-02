import { afterEach, expect, setDefaultTimeout, test } from "bun:test"
import { noop } from "../src/noop.ts"
import { replayPlanBlockers } from "../src/planBlockerReplay.ts"
import type { Plan, Task } from "../src/types.ts"
import { removeFixtures } from "./execution.ts"
import {
  fixture,
  LIFECYCLE_TEST_TIMEOUT_MS,
  lifecycleDirectories,
  savedBlocker,
  taskGate,
} from "./lifecycleFixtures.ts"
import { required } from "./required.ts"

afterEach(() => removeFixtures(lifecycleDirectories.splice(0)))

setDefaultTimeout(LIFECYCLE_TEST_TIMEOUT_MS)

/** The fixture plan with `bootstrap` made to wait for an added `supplier` task that has not landed. */
function waitingOnSupplier(plan: Plan, supplier: Partial<Task>): Plan {
  const consumer = required(
    plan.tasks.find((task) => task.id === "consumer"),
    "plan tasks consumer",
  )
  const added: Task = { ...consumer, id: "supplier", dependsOn: [], ...supplier }
  const tasks = plan.tasks.map((task) => {
    if (task.id === "bootstrap") {
      return { ...task, dependsOn: ["supplier"] }
    }
    return task
  })
  return { ...plan, tasks: [...tasks, added] }
}

test("replay defers a failed task that now waits for an added task to land, without running its gates", async () => {
  const { root, plan } = await fixture()
  await savedBlocker(root)
  const config = taskGate("unreachable", "false")
  const proof = await replayPlanBlockers(root, waitingOnSupplier(plan, {}), config, {
    onCleanupFailure: noop,
  })
  expect(proof).toEqual([
    "Original plan blocker 'bootstrap': deferred, it now waits for supplier to land, so its gates run on a tree that carries that work once the resume reaches it",
  ])
})

test("replay still judges a failed task whose added dependency is gated, since a gated task never lands", async () => {
  const { root, plan } = await fixture()
  await savedBlocker(root)
  const config = taskGate("unreachable", "false")
  await expect(
    replayPlanBlockers(root, waitingOnSupplier(plan, { gated: true }), config, {
      onCleanupFailure: noop,
    }),
  ).rejects.toThrow("Original plan blocker 'bootstrap'")
})

test("replay still judges a failed task whose dependency is not in the plan", async () => {
  const { root, plan } = await fixture()
  await savedBlocker(root)
  const config = taskGate("unreachable", "false")
  const tasks = plan.tasks.map((task) => {
    if (task.id === "bootstrap") {
      return { ...task, dependsOn: ["absent"] }
    }
    return task
  })
  await expect(
    replayPlanBlockers(root, { ...plan, tasks }, config, { onCleanupFailure: noop }),
  ).rejects.toThrow("Original plan blocker 'bootstrap'")
})

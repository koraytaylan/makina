import { expect, test } from "bun:test"
import { mkdir, rm } from "node:fs/promises"
import { join } from "node:path"
import { slugDir } from "@makina/core/checkpoint.ts"
import { clearRunActivity, writeRunActivity } from "@makina/core/factoryActivity.ts"
import type { FactoryDeps } from "@makina/core/factoryTypes.ts"
import { readFactoryActivity } from "@makina/core/progress.ts"
import {
  ACTIVITY_UNITS,
  activitySnapshot,
  LARGE_LABEL_CHARACTERS,
  scratch,
} from "./factoryContextSupport.ts"

test("overlapping activity updates apply in issue order, so a slow earlier snapshot never wins", async () => {
  const root = await scratch()
  const owner = { root, plan: { slug: "0001-plan" } } as unknown as FactoryDeps
  // A detached reporter snapshot is still in flight when the awaited publication is issued.
  const detached = writeRunActivity(owner, activitySnapshot("x".repeat(LARGE_LABEL_CHARACTERS), 1))
  const latest = activitySnapshot("final batch", 2)
  await writeRunActivity(owner, latest)
  await detached
  expect(await readFactoryActivity(root, "0001-plan")).toEqual(latest)
  // A failed update rejects only its caller; the queue keeps applying later updates.
  const activityPath = join(slugDir(root, "0001-plan"), "activity.json")
  await rm(activityPath)
  await mkdir(activityPath)
  await expect(writeRunActivity(owner, latest)).rejects.toThrow()
  await rm(activityPath, { recursive: true })
  const cleared = clearRunActivity(owner)
  const stale = writeRunActivity(owner, activitySnapshot("after clear", ACTIVITY_UNITS))
  await Promise.all([cleared, stale])
  expect((await readFactoryActivity(root, "0001-plan"))?.label).toBe("after clear")
  await clearRunActivity(owner)
  expect(await readFactoryActivity(root, "0001-plan")).toBeUndefined()
})

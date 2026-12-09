/** An automatic repair whose lock no process is named in: it is not left to a supervisor, it stops and says what frees it. */
import { expect, test } from "bun:test"
import { mkdir, readFile, utimes, writeFile } from "node:fs/promises"
import process from "node:process"
import { selfRepairLockPath, slugDir } from "../src/checkpoint.ts"
import { LOCK_STALE_MS, ownerlessLockCause } from "../src/checkpointLock.ts"
import { PluginLifetime } from "../src/pluginLifetime.ts"
import { repairFailedRun } from "../src/pluginSelfRepair.ts"
import { scratchDirectories } from "./execution.ts"
import {
  BLOCKER,
  dependencies,
  lastRepairBudget,
  SLUG,
  supervisionOf,
} from "./pluginSelfRepairFixture.ts"

const scratch = scratchDirectories("makina-self-repair-lock-")

/** Plant the automatic-repair lock of the fixture plan holding `text`, and run its repair, which must not start. */
async function repairOver(text: string, ageMs = 0) {
  const root = await scratch()
  const lock = selfRepairLockPath(root, SLUG)
  await mkdir(slugDir(root, SLUG), { recursive: true })
  await writeFile(lock, text)
  const then = new Date(Date.now() - ageMs)
  await utimes(lock, then, then)
  const unreached = supervisionOf(new PluginLifetime(), () =>
    Promise.reject(new Error("the repair ran")),
  )
  const end = await repairFailedRun(dependencies(root), BLOCKER, unreached, {
    prior: 0,
    budget: lastRepairBudget(),
  })
  return { end, lock, kept: await readFile(lock, "utf8") }
}

test.each([
  ["is empty", ""],
  ["holds text that is no JSON", "not json"],
  ["holds JSON that names no process", "{}"],
])("a repair whose lock %s ends stopped naming the lock, and leaves it", async (_name, text) => {
  const { end, lock, kept } = await repairOver(text)
  expect(end).toEqual({ kind: "stopped", reason: ownerlessLockCause(lock) })
  expect(kept).toBe(text)
})

test("a repair whose lock names a live process is left to that supervisor", async () => {
  const text = JSON.stringify({ pid: process.pid, at: Date.now(), token: "planted" })
  const { end, kept } = await repairOver(text)
  expect(end).toEqual({ kind: "yielded" })
  expect(kept).toBe(text)
})

test("a repair whose lock holds no owner past the stale age ends stopped with the refusal naming the lock", async () => {
  const { end, lock } = await repairOver("", LOCK_STALE_MS + 1)
  expect(end).toMatchObject({
    kind: "stopped",
    reason: expect.stringContaining(`refused: cannot parse owner of ${lock}`),
  })
})

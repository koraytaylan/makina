import { expect, test } from "bun:test"
import { executeTaskAction } from "../src/taskAction.ts"
import { driveTaskOrchestrator } from "../src/taskOrchestrator.ts"
import {
  COMPLETE,
  driver,
  fixture,
  hangOrchestratorTurns,
  SHORT_SUMMARY_GRACE_MS,
} from "./taskOrchestratorHarness.ts"
import { within } from "./timing.ts"

const IDLE_EXHAUSTED = /made no makina_task call for 20 ms, 3 times/u

test("an idle coordinator turn is interrupted and re-prompted to drive the tool", async () => {
  const h = fixture(() => "unused")
  h.task.idleLimitMs = SHORT_SUMMARY_GRACE_MS
  hangOrchestratorTurns(h)
  const texts: string[] = []
  h.api.prompt = ({ sessionID, id, text }) => {
    texts.push(text)
    // Only the re-prompt after the idle interruption drives the task, then ends its turn.
    if (texts.length > 1) {
      h.api.wait = () => Promise.resolve()
      executeTaskAction(sessionID, { action: "advance" }, new AbortController().signal).catch(
        () => undefined,
      )
    }
    return Promise.resolve({ id })
  }
  const result = await within(driveTaskOrchestrator(h.task, driver()), "the coordinator drive")
  expect(result.outcome).toEqual(COMPLETE.outcome)
  expect(texts[1]).toContain("do not wait, poll or sleep")
  expect(h.interrupted).toContain(h.task.id)
})

test("a coordinator idle through every restart fails the task naming the idle bound", async () => {
  const h = fixture(() => "unused")
  h.task.idleLimitMs = SHORT_SUMMARY_GRACE_MS
  hangOrchestratorTurns(h)
  h.api.prompt = ({ id }) => Promise.resolve({ id })
  await expect(
    within(driveTaskOrchestrator(h.task, driver()), "the coordinator drive"),
  ).rejects.toThrow(IDLE_EXHAUSTED)
})

/** What redraws the pane for work outside a run: a work card or the watch's activity changing in this process. */
import { expect, test } from "bun:test"
import { startApprovalControl } from "@makina/core/approvalControl.ts"
import { writeFactoryConfigText } from "@makina/core/config.ts"
import { saveIntakeRecord } from "@makina/core/intakeRecord.ts"
import { itemDigest } from "@makina/core/intakeText.ts"
import { withStateHome } from "@makina/core/test/env.ts"
import { scratchDirectories } from "@makina/core/test/execution.ts"
import { CARD_START, sampleCard } from "@makina/core/test/workCardFixture.ts"
import { removeWatchActivity, saveWatchActivity } from "@makina/core/watchActivityRecord.ts"
import { removeWorkCard, saveWorkCard } from "@makina/core/workCards.ts"
import { trackerTarget } from "@makina/core/workSource.ts"
import { bridgeRefusal } from "../src/bridgeProtocol.ts"
import type { BridgeProducer } from "../src/bridgeQueue.ts"
import { redrawOnWorkChange } from "../src/workRedraw.ts"
import { repository } from "./claudeBridgeHarness.ts"
import { fakeQueue } from "./claudeLifecycleFixtures.ts"

const scratch = scratchDirectories("claude-work-redraw-")
const ACTIVITY = { startedAt: CARD_START, now: "looking at the request of 0001-add" }
const REFRESH = "enqueue:ui.refresh"

test("a work card saved or removed, and the watch's activity saved or removed, each ask the mod to redraw once", () =>
  withStateHome("claude-work-redraw-state-", async () => {
    const root = await repository(scratch)
    const { queue, calls } = fakeQueue()
    const stop = redrawOnWorkChange(queue)
    const card = sampleCard({ item: "ABC-1", title: "Taken ABC-1" })
    await saveWorkCard(root, card)
    expect(calls).toEqual([REFRESH])
    await removeWorkCard(root, card.id)
    expect(calls).toEqual([REFRESH, REFRESH])
    await saveWatchActivity(root, ACTIVITY)
    await removeWatchActivity(root)
    expect(calls).toEqual([REFRESH, REFRESH, REFRESH, REFRESH])
    stop()
  }))

test("a tracker item's record, the settings and an approval changing each ask the mod to redraw", () =>
  withStateHome("claude-work-redraw-changes-", async () => {
    const root = await repository(scratch)
    const { queue, calls } = fakeQueue()
    const stop = redrawOnWorkChange(queue)
    await saveIntakeRecord(root, {
      ...trackerTarget("github", "https://api.github.com", "acme/widgets"),
      key: "7",
      url: "https://example.invalid/7",
      title: "Add math",
      digest: itemDigest({ title: "Add math", body: "Add it." }),
      state: "planning",
      attempts: 1,
    })
    expect(calls).toEqual([REFRESH])
    await writeFactoryConfigText(root, "concurrency = 2")
    expect(calls).toEqual([REFRESH, REFRESH])
    const approval = await startApprovalControl(root, new AbortController().signal, "plans/a")
    await approval.dispose()
    expect(calls).toEqual([REFRESH, REFRESH, REFRESH, REFRESH])
    stop()
  }))

test("once stopped, the redraws stop with it, and a queue that refuses a redraw is no error", () =>
  withStateHome("claude-work-redraw-stop-", async () => {
    const root = await repository(scratch)
    const { queue, calls } = fakeQueue()
    const stop = redrawOnWorkChange(queue)
    stop()
    await saveWatchActivity(root, ACTIVITY)
    await saveWorkCard(root, sampleCard({ item: "ABC-2" }))
    expect(calls).toEqual([])
    const refusing: BridgeProducer = {
      ...queue,
      enqueue: () => bridgeRefusal("closed", "the queue is closed"),
    }
    const stopRefusing = redrawOnWorkChange(refusing)
    await saveWatchActivity(root, ACTIVITY)
    stopRefusing()
  }))

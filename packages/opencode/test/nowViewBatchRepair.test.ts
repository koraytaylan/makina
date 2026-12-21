/**
 * A repair of a planning batch on the Now view: on screen with its phase and roles, stoppable, and
 * holding the batch, so neither an approval nor a second repair works on it meanwhile.
 */
import { afterEach, expect, test } from "bun:test"
import { markDraftReviewed } from "@makina/core/draftRepair.ts"
import { requestNamedStop } from "@makina/core/operationStop.ts"
import { approvePlanningBranch } from "@makina/core/planningApproval.ts"
import { createPlanningBranch } from "@makina/core/planningBranch.ts"
import { holdPlanningBatch } from "@makina/core/planningHold.ts"
import { listPlanningRecords, savePlanningRecord } from "@makina/core/planningRecords.ts"
import type { PlanningRecord } from "@makina/core/planningTypes.ts"
import { operationMarkers } from "@makina/core/stopTargets.ts"
import { reviewedBatch } from "@makina/core/test/planFixture.ts"
import { STEP_WAIT_MS, within } from "@makina/core/test/timing.ts"
import {
  accepting,
  actionsOf,
  blockWithHeadline,
  cardsOf,
  commitMathProbe,
  holdArchitect,
  stopTargetOf,
  viewWhen,
} from "./nowViewRepairFixture.ts"
import {
  closeRepairFixtures,
  FAST_RETRIES,
  fixture,
  hostDrivenRepairs,
} from "./repairCommandFixture.ts"

afterEach(closeRepairFixtures)

const TEST_TIMEOUT_MS = 60_000
const MATH = { slug: "math-core", objective: "Provide integer addition", dependsOn: [] }

/** A repository with one planning batch, reviewed unless `unreviewed`, and the request that repairs it. */
async function batchFixture(unreviewed = false, probe = true) {
  const h = await fixture()
  await h.configure(FAST_RETRIES)
  if (probe) {
    await commitMathProbe(h.root)
  }
  let batch = await reviewedBatch(await createPlanningBranch(h.root, "math-tools", "main", [MATH]))
  if (unreviewed) {
    batch = { ...batch, readyOid: undefined, unresolved: "one finding" }
    await savePlanningRecord(batch)
  }
  const slug = batch.plans[0]?.slug ?? ""
  return { h, batch, slug, request: `/makina-repair planning:math-tools/${slug}` }
}

async function saved(root: string, batch: PlanningRecord): Promise<PlanningRecord | undefined> {
  return (await listPlanningRecords(root)).find((record) => record.branch === batch.branch)
}

/** Start the repair of the fixture's batch, its architect held at work. */
async function heldRepair(fixtureBatch: Awaited<ReturnType<typeof batchFixture>>) {
  const { h, slug, request } = fixtureBatch
  const architect = holdArchitect(h, accepting([slug]))
  const repairs = hostDrivenRepairs(h)
  const { signal } = new AbortController()
  const outcome = repairs.repairAutomatically(h.root, "invoking-session", request, { signal }).then(
    (result) => result,
    (error: unknown) => String(error),
  )
  await architect.working()
  return { repairs, architect, outcome }
}

test(
  "a repair of an unreviewed batch is on screen with its phase, roles and stop, and no review is offered",
  async () => {
    const batch = await batchFixture(true)
    const before = await viewWhen(batch.h.root, () => true)
    expect(actionsOf(before).map((action) => action.label)).toContain("review it")
    const repair = await heldRepair(batch)
    const view = await viewWhen(batch.h.root, ({ blocks }) =>
      cardsOf(blocks[0]).some((entry) => entry.agents.length > 0),
    )
    const [block] = view.blocks
    expect(view.blocks).toHaveLength(1)
    expect(block).toMatchObject({ state: "repairing", headline: "Repairing" })
    expect(block?.sentence).toStartWith("An architect repairs: pass 1")
    const [card] = cardsOf(block)
    expect(card).toMatchObject({ title: "Repair", stage: "repair", subtitle: batch.slug })
    expect(card?.agents.map((agent) => agent.name)).toContain("architect")
    expect(block?.actions).toMatchObject([{ kind: "stop" }])
    expect(actionsOf(view).map((action) => action.label)).not.toContain("review it")
    expect(view.opens).toEqual([`${block?.id}|work`])
    repair.architect.release()
    await within(repair.outcome, "the repair", STEP_WAIT_MS)
    expect(
      (await viewWhen(batch.h.root, ({ blocks }) => blocks[0]?.id !== block?.id)).blocks,
    ).toMatchObject([{ headline: "Waiting for you" }])
  },
  TEST_TIMEOUT_MS,
)

test(
  "a ready batch under repair offers no approval, is refused one, and keeps its approval mark",
  async () => {
    const batch = await batchFixture()
    const ready = await viewWhen(batch.h.root, () => true)
    expect(actionsOf(ready).map((action) => action.kind)).toContain("approve")
    const repair = await heldRepair(batch)
    const view = await viewWhen(batch.h.root, ({ blocks }) => blocks[0]?.headline === "Repairing")
    expect(view.blocks.map((block) => block.headline)).toEqual(["Repairing"])
    expect(actionsOf(view).map((action) => action.kind)).not.toContain("approve")
    await expect(approvePlanningBranch(batch.h.root, batch.batch.branch)).rejects.toThrow(
      `refused: ${batch.batch.branch} is under repair`,
    )
    expect((await saved(batch.h.root, batch.batch))?.approvedOid).toBeUndefined()
    repair.architect.release()
    await within(repair.outcome, "the repair", STEP_WAIT_MS)
    await approvePlanningBranch(batch.h.root, batch.batch.branch)
    const approved = (await saved(batch.h.root, batch.batch))?.approvedOid
    expect(approved).toBeDefined()
    // A repair that was admitted before the approval must not erase its mark.
    await markDraftReviewed(batch.batch)
    expect((await saved(batch.h.root, batch.batch))?.approvedOid).toBe(approved)
  },
  TEST_TIMEOUT_MS,
)

test(
  "a second repair of a batch under repair is refused and adds nothing to the view",
  async () => {
    const batch = await batchFixture()
    const repair = await heldRepair(batch)
    const other = hostDrivenRepairs(batch.h)
    const { signal } = new AbortController()
    await expect(
      other.repairAutomatically(batch.h.root, "another-chat", batch.request, { signal }),
    ).rejects.toThrow(`refused: ${batch.batch.branch} is under repair`)
    await blockWithHeadline(batch.h.root, "Repairing")
    repair.architect.release()
    await within(repair.outcome, "the repair", STEP_WAIT_MS)
  },
  TEST_TIMEOUT_MS,
)

test(
  "a repair of a batch being approved is refused and leaves nothing on the view",
  async () => {
    const batch = await batchFixture()
    const approval = await holdPlanningBatch(batch.h.root, batch.batch.branch, "approval")
    const repairs = hostDrivenRepairs(batch.h)
    const { signal } = new AbortController()
    await expect(
      repairs.repairAutomatically(batch.h.root, "invoking-session", batch.request, { signal }),
    ).rejects.toThrow(`refused: ${batch.batch.branch} is being approved`)
    await approval.release()
    expect((await viewWhen(batch.h.root, () => true)).blocks).toMatchObject([
      { headline: "Waiting for you" },
    ])
  },
  TEST_TIMEOUT_MS,
)

test(
  "a repair whose proof fails on the host reads as rejected, with the command that starts it again",
  async () => {
    const batch = await batchFixture(false, false)
    const repair = await heldRepair(batch)
    repair.architect.release()
    await within(repair.outcome, "the rejected repair", STEP_WAIT_MS)
    const block = await blockWithHeadline(batch.h.root, "Repair rejected")
    expect(block).toMatchObject({ state: "needs you", rail: { tone: "failed" } })
    expect(cardsOf(block)[0]?.actions.map((action) => action.label)).toContain("repair again")
  },
  TEST_TIMEOUT_MS,
)

test.each([
  ["its stop button", (target: string, _slug: string) => target],
  ["its planning reference", (_target: string, slug: string) => `planning:math-tools/${slug}`],
  ["its plan", (_target: string, slug: string) => slug],
])(
  "a repair of a planning batch is stopped by %s, and leaves the batch as it was",
  async (_route, argument) => {
    const batch = await batchFixture()
    const repair = await heldRepair(batch)
    const block = await blockWithHeadline(batch.h.root, "Repairing")
    const markers = await operationMarkers(batch.h.root, [])
    expect(markers.map((marker) => marker.label)).toEqual([`repair of ${batch.slug}`])
    await requestNamedStop(batch.h.root, argument(stopTargetOf(block), batch.slug), "chat")
    expect(await within(repair.outcome, "the stopped repair", STEP_WAIT_MS)).toContain("stopped")
    const after = await viewWhen(
      batch.h.root,
      ({ blocks }) => blocks[0]?.headline === "Waiting for you",
    )
    expect(after.blocks.map((entry) => entry.headline)).toEqual(["Waiting for you"])
    expect(actionsOf(after).map((action) => action.kind)).toContain("approve")
  },
  TEST_TIMEOUT_MS,
)

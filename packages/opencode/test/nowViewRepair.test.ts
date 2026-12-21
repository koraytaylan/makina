/**
 * A repair of published plans, or one that names no plan, on the Now view: on screen from the moment
 * its command is accepted, stoppable in every phase, and one block for one repair.
 */
import { afterEach, expect, test } from "bun:test"
import { cp } from "node:fs/promises"
import { join } from "node:path"
import { saveCheckpoint } from "@makina/core/checkpoint.ts"
import { SESSION_ID_FIELD } from "@makina/core/externalKeys.ts"
import { gitOk } from "@makina/core/git.ts"
import { revParse } from "@makina/core/gitRepository.ts"
import { actionCommand } from "@makina/core/nowAction.ts"
import { requestNamedStop } from "@makina/core/operationStop.ts"
import { liveFactoryPlans, operationMarkers } from "@makina/core/stopTargets.ts"
import { baseCheckpoint } from "@makina/core/test/checkpointFixtures.ts"
import { STEP_WAIT_MS, within } from "@makina/core/test/timing.ts"
import {
  accepting,
  actionsOf,
  blockWithHeadline,
  cardsOf,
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
import { ACCEPT_REPAIR } from "./repairSessionHarness.ts"

afterEach(closeRepairFixtures)

const TEST_TIMEOUT_MS = 60_000
const CONVERSATION = "invoking-session"
const PLAN = "0004-target"
const REQUEST = "repair plan 4"
const FREE_TEXT = "repair the build configuration of the plans"

type Fixture = Awaited<ReturnType<typeof fixture>>

async function repairFixture(): Promise<Fixture> {
  const h = await fixture()
  await h.configure(FAST_RETRIES)
  return h
}

/** Start a repair of `request` with `repairs`, answering what it ends in. */
function start(h: Fixture, repairs: ReturnType<typeof hostDrivenRepairs>, request: string) {
  const { signal } = new AbortController()
  return repairs.repairAutomatically(h.root, CONVERSATION, request, { signal }).then(
    (result) => result,
    (error: unknown) => String(error),
  )
}

async function addSecondPlan(h: Fixture): Promise<void> {
  await cp(join(h.root, "docs/plans", PLAN), join(h.root, "docs/plans/0005-second"), {
    recursive: true,
  })
  await gitOk(h.root, ["add", "--", "docs/plans"])
  await gitOk(h.root, ["commit", "-qm", "chore: second plan"])
}

test(
  "a repair is on screen and stoppable while it is admitted, before its targets are settled",
  async () => {
    const h = await repairFixture()
    const model = Promise.withResolvers<boolean>()
    const repairs = hostDrivenRepairs(h, () => model.promise)
    const outcome = start(h, repairs, REQUEST)
    const view = await viewWhen(h.root, ({ blocks }) =>
      (blocks[0]?.sentence ?? "").includes("architect model"),
    )
    expect(view.blocks).toMatchObject([{ state: "repairing", headline: "Repairing" }])
    const block = view.blocks[0] as (typeof view.blocks)[number]
    const [stop] = block.actions
    expect(actionCommand(stop as NonNullable<typeof stop>)).toEqual({
      name: "makina-stop-plan",
      args: stopTargetOf(block),
    })
    expect((await operationMarkers(h.root, [])).map((marker) => marker.label)).toEqual([
      `repair of ${REQUEST}`,
    ])
    await requestNamedStop(h.root, stopTargetOf(block), "chat")
    expect((await blockWithHeadline(h.root, "Stopping")).actions).toEqual([])
    model.resolve(true)
    expect(await within(outcome, "the stopped repair", STEP_WAIT_MS)).toContain("stopped")
    expect((await viewWhen(h.root, ({ blocks }) => blocks.length === 0)).blocks).toEqual([])
  },
  TEST_TIMEOUT_MS,
)

test(
  "a repair that names no plan is on screen with its roles and is stopped by its own name",
  async () => {
    const h = await repairFixture()
    const architect = holdArchitect(h, ACCEPT_REPAIR)
    const repairs = hostDrivenRepairs(h)
    const outcome = start(h, repairs, FREE_TEXT)
    await architect.working()
    const view = await viewWhen(h.root, ({ blocks }) =>
      cardsOf(blocks[0]).some((card) => card.agents.length > 0),
    )
    expect(view.blocks).toMatchObject([
      { state: "repairing", headline: "Repairing", subject: { title: FREE_TEXT } },
    ])
    expect(view.blocks[0]?.rail.steps).toEqual(["repair"])
    expect((await liveFactoryPlans(h.root)).plans).toEqual([])
    const block = await blockWithHeadline(h.root, "Repairing")
    await requestNamedStop(h.root, stopTargetOf(block), "chat")
    await within(outcome, "the stopped repair", STEP_WAIT_MS)
    expect((await viewWhen(h.root, ({ blocks }) => blocks.length === 0)).blocks).toEqual([])
  },
  TEST_TIMEOUT_MS,
)

test(
  "a repair of several plans is one block that names the others and shows Stopping",
  async () => {
    const h = await repairFixture()
    await addSecondPlan(h)
    const architect = holdArchitect(h, ACCEPT_REPAIR)
    const repairs = hostDrivenRepairs(h)
    const outcome = start(h, repairs, "repair plans 4,5")
    await architect.working()
    const view = await viewWhen(h.root, ({ blocks }) =>
      cardsOf(blocks[0]).some((card) => card.agents.length > 0),
    )
    expect(view.blocks).toHaveLength(1)
    const [block] = view.blocks
    expect(block).toMatchObject({ headline: "Repairing" })
    expect(block?.sections.find((section) => section.id === "included")).toMatchObject({
      rows: [{ plan: "0005-second" }],
    })
    // The roles' interrupt is held, so the stopped repair is still unwinding while the view is read.
    const interrupted = Promise.withResolvers<void>()
    h.interrupt.mockImplementation(() => interrupted.promise)
    await requestNamedStop(h.root, "0005-second", "chat")
    expect((await blockWithHeadline(h.root, "Stopping")).actions).toEqual([])
    interrupted.resolve()
    await within(outcome, "the stopped repair", STEP_WAIT_MS)
    const after = await viewWhen(h.root, ({ blocks }) => blocks.length === 0)
    expect(after.blocks).toEqual([])
  },
  TEST_TIMEOUT_MS,
)

test(
  "a repair waiting for its chat says so",
  async () => {
    const h = await repairFixture()
    const repairs = hostDrivenRepairs(h, undefined, { toolCalling: "code-mode" })
    await repairs.start(h.root, { [SESSION_ID_FIELD]: CONVERSATION, prompt: { text: REQUEST } })
    const block = await blockWithHeadline(h.root, "Repairing \u00b7 waiting for this chat")
    expect(block.waits).toBe("this chat's next step continues it")
    expect(block.sentence).toBe("Waiting for this chat to take the repair.")
    await requestNamedStop(h.root, stopTargetOf(block), "chat")
    expect((await viewWhen(h.root, ({ blocks }) => blocks.length === 0)).blocks).toEqual([])
    await repairs.dispose()
  },
  TEST_TIMEOUT_MS,
)

test(
  "a repair the host unloads stays on screen as interrupted, with the command that starts it again",
  async () => {
    const h = await repairFixture()
    const repairs = hostDrivenRepairs(h, undefined, { toolCalling: "code-mode" })
    await repairs.start(h.root, { [SESSION_ID_FIELD]: CONVERSATION, prompt: { text: REQUEST } })
    await repairs.dispose()
    const block = await blockWithHeadline(h.root, "Repair interrupted")
    expect(block.state).toBe("needs you")
    expect(cardsOf(block)[0]?.actions).toMatchObject([
      { kind: "repair", label: "repair again", target: REQUEST },
    ])
  },
  TEST_TIMEOUT_MS,
)

test(
  "a repair that fails stays on screen with its cause until the same repair starts again",
  async () => {
    const h = await repairFixture()
    h.setWorker(() => Promise.reject(new Error("the provider is down")))
    const repairs = hostDrivenRepairs(h)
    await within(start(h, repairs, REQUEST), "the failed repair", STEP_WAIT_MS)
    const failed = await blockWithHeadline(h.root, "Repair failed")
    expect(failed).toMatchObject({ state: "needs you", rail: { tone: "failed" } })
    expect(cardsOf(failed)[0]?.cause).toContain("the provider is down")
    const architect = holdArchitect(h, ACCEPT_REPAIR)
    const again = start(h, repairs, REQUEST)
    await architect.working()
    await blockWithHeadline(h.root, "Repairing")
    architect.release()
    await within(again, "the second repair", STEP_WAIT_MS)
    expect((await viewWhen(h.root, ({ blocks }) => blocks.length === 0)).blocks).toEqual([])
  },
  TEST_TIMEOUT_MS,
)

test(
  "a repair that needs answers keeps its questions on screen",
  async () => {
    const h = await repairFixture()
    const rejecting = JSON.stringify({
      verdict: "REJECT",
      findings: [{ title: "The witness covers one task only", fix: "Run every check." }],
    })
    const architect = holdArchitect(h, rejecting)
    const repairs = hostDrivenRepairs(h)
    const outcome = start(h, repairs, REQUEST)
    await architect.working()
    architect.release()
    await within(outcome, "the repair", STEP_WAIT_MS)
    const block = await blockWithHeadline(h.root, "Repair needs your answers")
    expect(block.sentence).toBe("Type /makina-repair again with your answers.")
    expect(block.sections.find((section) => section.id === "questions")).toMatchObject({
      rows: [{ label: expect.stringContaining("The witness covers one task only") }],
    })
  },
  TEST_TIMEOUT_MS,
)

test(
  "a repair of a failed run replaces its block, and its failure is shown over the run's own actions",
  async () => {
    const h = await repairFixture()
    const head = await revParse(h.root, "HEAD")
    await saveCheckpoint(
      h.root,
      baseCheckpoint(h.root, {
        slug: PLAN,
        phase: "failed",
        base: head,
        failureReason: "task proof failed",
        updatedAt: Date.now(),
      }),
    )
    const model = Promise.withResolvers<boolean>()
    const repairs = hostDrivenRepairs(h, () => model.promise)
    const outcome = start(h, repairs, REQUEST)
    const during = await viewWhen(h.root, ({ blocks }) => blocks[0]?.headline === "Repairing")
    expect(during.blocks).toHaveLength(1)
    expect(actionsOf(during).map((action) => action.kind)).not.toContain("resume")
    model.resolve(false)
    await within(outcome, "the refused repair", STEP_WAIT_MS)
    const after = await blockWithHeadline(h.root, "Repair failed")
    const kinds = cardsOf(after).flatMap((card) => card.actions.map((action) => action.kind))
    expect(kinds).toContain("repair")
  },
  TEST_TIMEOUT_MS,
)

test(
  "a repair of a landed plan stands on the landed step",
  async () => {
    const h = await repairFixture()
    const head = await revParse(h.root, "HEAD")
    await saveCheckpoint(
      h.root,
      baseCheckpoint(h.root, { slug: PLAN, phase: "landed", base: head, updatedAt: Date.now() }),
    )
    const architect = holdArchitect(h, accepting([PLAN]))
    const repairs = hostDrivenRepairs(h)
    const outcome = start(h, repairs, REQUEST)
    await architect.working()
    const block = await blockWithHeadline(h.root, "Repairing")
    expect(block.rail.steps[block.rail.current]).toBe("landed")
    await requestNamedStop(h.root, PLAN, "chat")
    await within(outcome, "the stopped repair", STEP_WAIT_MS)
  },
  TEST_TIMEOUT_MS,
)

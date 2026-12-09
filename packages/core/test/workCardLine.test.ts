/** One card's writer: changes saved in order, the card removed at the end, and every failure logged and swallowed. */
import { expect, test } from "bun:test"
import { workCardLine } from "../src/workCardLine.ts"
import { readWorkCards } from "../src/workCards.ts"
import { fixture, registerPlanningBranchFixtures } from "./planningBranchFixture.ts"
import { pollUntil } from "./timing.ts"
import { SETTLE_MS, sampleCard } from "./workCardFixture.ts"

registerPlanningBranchFixtures()

/** Polls for a card write that settles in the background. */
const CARD_POLLS = { attempts: 500, intervalMs: 10 }

/** The stages of the cards on disk. */
async function storedStages(root: string): Promise<string[]> {
  return (await readWorkCards(root)).cards.map((card) => card.stage)
}

test("a bound line saves its card at once, each change after it in order, and removes it at the end", async () => {
  const root = await fixture()
  const logs: string[] = []
  const line = workCardLine(sampleCard(), (message) => logs.push(message))
  line.bind(root)
  line.update((card) => ({ ...card, stage: "recording" }))
  line.update((card) => ({ ...card, stage: "ready", note: "plans/item-1" }))
  await line.end()
  expect(await readWorkCards(root)).toEqual({ cards: [], issues: [] })
  expect(logs).toEqual([])
})

test("the card on disk before the end is the last change, stamped with the time it was made", async () => {
  const root = await fixture()
  const line = workCardLine(sampleCard(), () => undefined)
  line.bind(root)
  const before = Date.now()
  line.update((card) => ({ ...card, stage: "ready" }))
  await pollUntil(async () => (await storedStages(root)).includes("ready"), CARD_POLLS)
  const [stored] = (await readWorkCards(root)).cards
  expect(stored?.stage).toBe("ready")
  expect(stored?.updatedAt).toBeGreaterThanOrEqual(before)
  await line.end()
})

test("a line not yet bound writes nothing, and saves the card as it then stands once bound", async () => {
  const root = await fixture()
  const line = workCardLine(sampleCard(), () => undefined)
  line.update((card) => ({ ...card, stage: "recording" }))
  await Bun.sleep(SETTLE_MS)
  expect((await readWorkCards(root)).cards).toEqual([])
  line.bind(root)
  line.bind(root)
  await pollUntil(async () => (await storedStages(root)).length > 0, CARD_POLLS)
  expect(await storedStages(root)).toEqual(["recording"])
  await line.end()
})

test("a line that ends before it is bound removes nothing and settles", async () => {
  const line = workCardLine(sampleCard(), () => undefined)
  await line.end()
  expect(line).toBeDefined()
})

test("a change after the end writes nothing, and a bind after the end saves no card", async () => {
  const root = await fixture()
  const line = workCardLine(sampleCard(), () => undefined)
  line.bind(root)
  await line.end()
  line.update((card) => ({ ...card, stage: "ready" }))
  line.bind(root)
  await Bun.sleep(SETTLE_MS)
  expect((await readWorkCards(root)).cards).toEqual([])
})

test("a reducer that throws is logged and changes nothing", async () => {
  const root = await fixture()
  const logs: string[] = []
  const line = workCardLine(sampleCard(), (message) => logs.push(message))
  line.bind(root)
  line.update(() => {
    throw new Error("reducer failed")
  })
  line.update((card) => ({ ...card, stage: "recording" }))
  await pollUntil(async () => (await storedStages(root)).includes("recording"), CARD_POLLS)
  expect(logs).toEqual(["work card reading:ABC-12 could not be changed: reducer failed"])
  await line.end()
})

test("a card the shape refuses is logged as not saved, and the line goes on with the next change", async () => {
  const root = await fixture()
  const logs: string[] = []
  const line = workCardLine(sampleCard(), (message) => logs.push(message))
  line.bind(root)
  line.update((card) => ({ ...card, stage: "" }))
  line.update((card) => ({ ...card, stage: "ready" }))
  await line.end()
  expect(logs).toHaveLength(1)
  expect(logs[0]).toContain("could not be saved")
  expect(logs[0]).toContain("work card.stage is not a stage")
})

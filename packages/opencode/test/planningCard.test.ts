/**
 * The card of a host-driven planning: a row for each role session it runs, what it does as its
 * stage, gone once the batch is ready and kept with why otherwise, and never made by an item reading,
 * whose readers run through the same role sessions.
 */
import { expect, test } from "bun:test"
import { pollUntil } from "@makina/core/test/timing.ts"
import { onWorkChange, readWorkCards, type StoredWorkCard } from "@makina/core/workCards.ts"
import { itemWithParts, read, readerFor, registerReadingHooks } from "./itemReadingFixture.ts"
import {
  plan,
  plannerFor,
  proposal,
  registerDirectPlanningHooks,
  TEST_TIMEOUT_MS,
  width,
} from "./planningDirectFixture.ts"

registerDirectPlanningHooks()
registerReadingHooks()

/** Polls for a write the card makes in the background. */
const POLLS = { attempts: 500, intervalMs: 10 }

/** Every card state seen after each write for `root`, until stopped. */
function watchCards(root: string): { seen: StoredWorkCard[][]; stop: () => void } {
  const seen: StoredWorkCard[][] = []
  const stop = onWorkChange((checkout) => {
    if (checkout === root) {
      readWorkCards(checkout).then(
        (cards) => seen.push(cards.cards),
        () => undefined,
      )
    }
  })
  return { seen, stop }
}

test(
  "a planning keeps a card with a row for each role session while it runs, and none once ready",
  async () => {
    const { root, api, planner } = await plannerFor()
    api.discoveryReplies.push(proposal({ decisions: [width] }))
    const watched = watchCards(root)
    let during: StoredWorkCard | undefined
    const run = plan(planner, {
      ask: async () => {
        await pollUntil(async () => {
          const { cards } = await readWorkCards(root)
          during = cards.at(0)
          return cards.length === 1 && during?.stage === "deciding"
        }, POLLS)
        return ["64-bit"]
      },
    })
    await run.settled
    watched.stop()
    expect(during).toMatchObject({
      title: "Build math",
      stage: "deciding",
      stale: false,
      operation: { name: "Planning", state: "person" },
    })
    expect(during?.operation?.agents?.map((agent) => agent.state)).toEqual(["done"])
    expect(during?.model).toBe("test/architect#high")
    // The roles of authoring and review were rows too, and every one ended.
    const widest = Math.max(
      ...watched.seen.map((cards) => cards[0]?.operation?.agents?.length ?? 0),
    )
    expect(widest).toBeGreaterThan(1)
    expect(
      watched.seen.some((cards) => {
        const rows = cards[0]?.operation?.agents ?? []
        return rows.length > 1 && rows.every((row) => row.state === "done")
      }),
    ).toBe(true)
    expect((await readWorkCards(root)).cards).toEqual([])
  },
  TEST_TIMEOUT_MS,
)

test(
  "a planning that fails keeps one card with why, and reports it once",
  async () => {
    const { root, api, planner } = await plannerFor()
    api.discoveryReplies.push("no json", "still none")
    const run = plan(planner)
    await run.settled
    const { cards } = await readWorkCards(root)
    expect(cards.map((card) => card.operation?.state)).toEqual(["failed"])
    expect(run.phases.at(-1)).toBeUndefined()
  },
  TEST_TIMEOUT_MS,
)

test(
  "an item reading runs its readers through role sessions and makes no planning card",
  async () => {
    const { root, planner } = await readerFor()
    const watched = watchCards(root)
    const outcome = await read(planner, itemWithParts()).settled
    watched.stop()
    expect(outcome.kind).toBe("ready")
    expect(watched.seen).toEqual([])
    expect((await readWorkCards(root)).cards).toEqual([])
  },
  TEST_TIMEOUT_MS,
)

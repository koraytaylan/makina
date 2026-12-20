/**
 * The events a reading reports as its readers work: the item's reader, each task's reader, a task
 * left out, a task read again and a reader replaced, as `ItemReadingRequest.onReader` gets them, and
 * a callback that throws changing nothing of the reading.
 */
import { expect, test } from "bun:test"
import process from "node:process"
import { readTasks } from "@makina/core/itemQuotation.ts"
import { REREADS_PER_TASK } from "@makina/core/itemReadingParts.ts"
import type { ItemReaderEvent } from "@makina/core/itemReadingTypes.ts"
import { readingSentence } from "@makina/core/nowViewWorkCards.ts"
import { readingCard, reducedReadingCard } from "@makina/core/readingCard.ts"
import {
  itemWithParts,
  partReply,
  readerFor,
  registerReadingHooks,
  TEST_TIMEOUT_MS,
} from "./itemReadingFixture.ts"
import { signal } from "./planningApiState.ts"

registerReadingHooks()

const SUPERSEDED = "superseded by another sub-item"
const WRITER = { pid: process.pid, startedAt: 1 }
const rejected = (reason: string): string => JSON.stringify({ rejected: reason })

/** Read the item with `onReader`, answering the events it was given. */
async function readWith(
  planner: Awaited<ReturnType<typeof readerFor>>["planner"],
  onReader: (event: ItemReaderEvent) => void,
) {
  return await planner.readItem({
    sessionId: crypto.randomUUID(),
    source: "GitHub",
    item: itemWithParts(),
    onPhase: () => undefined,
    onReader,
    signal: signal(),
  })
}

/** The events of one key, in order. */
function eventsOf(events: readonly ItemReaderEvent[], key: string): string[] {
  return events.filter((event) => "key" in event && event.key === key).map((event) => event.kind)
}

test(
  "every reader reports its start and end, and a rejected task is reported left with its reason",
  async () => {
    const { api, planner } = await readerFor()
    api.partReplies.set("203", [rejected(SUPERSEDED)])
    const events: ItemReaderEvent[] = []
    const outcome = await readWith(planner, (event) => events.push(event))
    expect(outcome.kind).toBe("ready")
    expect(events[0]).toMatchObject({ kind: "item-started" })
    expect(events.filter((event) => event.kind === "item-read")).toEqual([
      { kind: "item-read", tasks: 3 },
    ])
    expect(eventsOf(events, "201")).toEqual(["task-started", "task-read"])
    expect(eventsOf(events, "203")).toEqual(["task-started", "task-left"])
    expect(events.find((event) => event.kind === "task-left")).toEqual({
      kind: "task-left",
      key: "203",
      reason: SUPERSEDED,
    })
    // Played into a card, the events leave one left row and a left-out sub-item.
    const card = events.reduce(
      (current, event, index) => reducedReadingCard(current, event, index + 1),
      readingCard(itemWithParts(), 0, WRITER),
    )
    expect(card.rows.map((row) => `${row.id} ${row.state}`)).toEqual([
      "reader:item done",
      "task:201 done",
      "task:202 done",
      "task:203 left",
    ])
    expect(card.left?.map((entry) => entry.key)).toEqual(["203"])
  },
  TEST_TIMEOUT_MS,
)

test(
  "a task read again because the task it waited for was left out is reported as read again",
  async () => {
    const { api, planner } = await readerFor()
    api.partReplies.set("201", [rejected(SUPERSEDED)])
    api.partReplies.set("202", [partReply("src/a.ts"), partReply("src/b.ts")])
    const events: ItemReaderEvent[] = []
    const outcome = await readWith(planner, (event) => events.push(event))
    expect(outcome.kind).toBe("ready")
    const parts = readTasks(itemWithParts()).length
    const initial = reducedReadingCard(
      readingCard(itemWithParts(), 0, WRITER),
      { kind: "phase", phase: { phase: "reading-parts", parts } },
      0,
    )
    const card = events.reduce(
      (current, event, index) => reducedReadingCard(current, event, index + 1),
      initial,
    )
    expect(readingSentence({ ...card, stale: false })).toContain(
      `1 of ${parts * REREADS_PER_TASK} rereads used`,
    )
    expect(eventsOf(events, "202")).toContain("task-again")
    expect(eventsOf(events, "202").filter((kind) => kind === "task-started")).toHaveLength(2)
    expect(eventsOf(events, "201")).toEqual(["task-started", "task-left"])
  },
  TEST_TIMEOUT_MS,
)

test(
  "a reader whose reply stays invalid is reported replaced by a fresh one, for its own task",
  async () => {
    const { api, planner } = await readerFor()
    api.partReplies.set("203", ["no json", "still no json", partReply("src/c.ts")])
    const events: ItemReaderEvent[] = []
    const outcome = await readWith(planner, (event) => events.push(event))
    expect(outcome.kind).toBe("ready")
    expect(events.filter((event) => event.kind === "reader-replaced")).toEqual([
      { kind: "reader-replaced", key: "203" },
    ])
  },
  TEST_TIMEOUT_MS,
)

test(
  "a callback that throws on every event changes nothing of the reading",
  async () => {
    const quiet = await readerFor()
    const expected = await readWith(quiet.planner, () => undefined)
    const { planner } = await readerFor()
    const outcome = await readWith(planner, () => {
      throw new Error("a view failed")
    })
    expect(outcome.kind).toBe("ready")
    if (outcome.kind !== "ready" || expected.kind !== "ready") {
      throw new Error("both readings must be ready")
    }
    expect(outcome.reading).toEqual(expected.reading)
  },
  TEST_TIMEOUT_MS,
)

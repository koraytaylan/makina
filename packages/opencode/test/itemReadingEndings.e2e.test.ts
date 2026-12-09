/** A tracker item read end to end through the planning host: readers, the host-written record, and every ending. */
import { expect, test } from "bun:test"
import { writeFile } from "node:fs/promises"
import { join } from "node:path"
import { noop } from "@makina/core/noop.ts"
import { listPlanningRecords } from "@makina/core/planningRecords.ts"
import { STEP_WAIT_MS, within } from "@makina/core/test/timing.ts"
import {
  ITEM_REPLY,
  ITEM_TITLE,
  itemWithParts,
  nothingLeft,
  part,
  read,
  readerFor,
  registerReadingHooks,
  TASK_TITLE_PREFIX,
  TEST_TIMEOUT_MS,
} from "./itemReadingFixture.ts"

registerReadingHooks()

const CYCLE_OF_201_AND_202 = /201 -> 202 -> 201|202 -> 201 -> 202/u
const NOTHING = { branches: "", records: 0, worktrees: 1 }

test(
  "an item reader that rejects declines the item and leaves nothing",
  async () => {
    const { root, api, planner } = await readerFor()
    api.itemReplies.push('{"rejected":"the text contradicts itself"}')
    const outcome = await read(planner, itemWithParts()).settled
    expect(outcome).toEqual({
      kind: "declined",
      cause: expect.stringContaining("the text contradicts itself"),
    })
    expect(api.readerTitles).toEqual([ITEM_TITLE])
    expect(await nothingLeft(root)).toEqual(NOTHING)
  },
  TEST_TIMEOUT_MS,
)

test(
  "the only sub-item rejecting its reader declines the item with it left out, and leaves nothing",
  async () => {
    const { root, api, planner } = await readerFor()
    api.partReplies.set("202", ['{"rejected":"no such module"}'])
    const run = read(planner, itemWithParts({ parts: [part("202")] }))
    const outcome = await run.settled
    expect(outcome).toEqual({
      kind: "declined",
      cause: "its one open sub-item cannot be worked",
      left: [{ key: "202", reason: "no such module" }],
    })
    expect(run.phases.at(-1)).toBeUndefined()
    expect(await nothingLeft(root)).toEqual(NOTHING)
  },
  TEST_TIMEOUT_MS,
)

test(
  "a malformed reply is corrected once in the reader's own session and then read",
  async () => {
    const { api, planner } = await readerFor()
    api.itemReplies.push(
      JSON.stringify({ ...ITEM_REPLY, toolchains: [] }),
      JSON.stringify(ITEM_REPLY),
    )
    const outcome = await read(planner, itemWithParts({ parts: undefined })).settled
    expect(outcome.kind).toBe("ready")
    const corrections = api.prompts.filter((text) =>
      text.startsWith("Format correction only, not a new reading"),
    )
    expect(corrections).toHaveLength(1)
    expect(corrections[0]).toContain("toolchains")
  },
  TEST_TIMEOUT_MS,
)

test(
  "a reply that stays malformed after its one correction is read again from a fresh reader, and fails the reading when that stays malformed too",
  async () => {
    const { root, api, planner } = await readerFor()
    api.itemReplies.push("no json at all", "still none", "nor here", "nor there")
    const outcome = await read(planner, itemWithParts()).settled
    expect(outcome).toEqual({ kind: "failed", cause: expect.stringContaining("item reader") })
    expect(
      api.prompts.filter((text) => text.startsWith("Format correction only, not a new reading")),
    ).toHaveLength(2)
    expect(api.readerTitles).toEqual([ITEM_TITLE, ITEM_TITLE])
    expect(await nothingLeft(root)).toEqual(NOTHING)
  },
  TEST_TIMEOUT_MS,
)

test(
  "a correction that discards a rejection is dropped, and a fresh reader replaces the reader",
  async () => {
    const { api, planner } = await readerFor()
    // The rejection is refused for its extra key; its correction is a reading, which no correction may make of it.
    api.itemReplies.push('{"rejected":"no","notes":"x"}', JSON.stringify(ITEM_REPLY))
    const outcome = await read(planner, itemWithParts()).settled
    expect(outcome.kind).toBe("ready")
    expect(api.readerTitles.filter((title) => title === ITEM_TITLE)).toHaveLength(2)
    expect(api.prompts.filter((text) => text.startsWith("Format correction only"))).toHaveLength(1)
  },
  TEST_TIMEOUT_MS,
)

test(
  "a reader that edits its read-only checkout fails the reading and leaves nothing",
  async () => {
    const { root, api, planner } = await readerFor()
    api.editing.add(`${TASK_TITLE_PREFIX}203`)
    const outcome = await read(planner, itemWithParts()).settled
    expect(outcome).toEqual({
      kind: "failed",
      cause: expect.stringContaining("mutated its read-only checkout"),
    })
    expect(await nothingLeft(root)).toEqual(NOTHING)
  },
  TEST_TIMEOUT_MS,
)

test(
  "a stop through the signal ends the reading stopped and leaves nothing",
  async () => {
    const { root, api, planner } = await readerFor()
    const controller = new AbortController()
    const started = Promise.withResolvers<void>()
    api.partStarted = (key) => {
      if (key === "202") {
        started.resolve()
        return new Promise(noop)
      }
      return Promise.resolve()
    }
    const run = read(planner, itemWithParts(), { signal: controller.signal })
    await within(started.promise, "a task reader's start", STEP_WAIT_MS)
    controller.abort(new Error("stop requested"))
    expect(await run.settled).toEqual({ kind: "stopped", cause: "stop requested" })
    expect(run.phases.at(-1)).toBeUndefined()
    expect(await nothingLeft(root)).toEqual(NOTHING)
  },
  TEST_TIMEOUT_MS,
)

test(
  "a dependency cycle among the tracker's own edges fails the reading naming the keys, and leaves nothing",
  async () => {
    const { root, planner } = await readerFor()
    const cyclic = itemWithParts({
      parts: [part("201", { blockedBy: ["202"] }), part("202", { blockedBy: ["201"] })],
    })
    const outcome = await read(planner, cyclic).settled
    expect(outcome).toEqual({
      kind: "failed",
      cause: expect.stringMatching(CYCLE_OF_201_AND_202),
    })
    expect(await nothingLeft(root)).toEqual(NOTHING)
  },
  TEST_TIMEOUT_MS,
)

test(
  "a failure while recording discards the branch it made",
  async () => {
    const { root, api, planner } = await readerFor()
    // The readers' replies are all well formed, but the settings the plan's own validation reads are
    // no longer valid by the time the record is made.
    api.partStarted = async (key) => {
      if (key === "203") {
        await writeFile(join(root, ".makina", "factory.toml"), "base_branch = ")
      }
    }
    const run = read(planner, itemWithParts())
    expect(await run.settled).toEqual({
      kind: "failed",
      cause: expect.stringContaining("factory.toml"),
    })
    // The record was under way: the branch was made, and the failure discarded it.
    expect(run.phases).toContainEqual({ phase: "recording" })
    expect(await nothingLeft(root)).toEqual(NOTHING)
  },
  TEST_TIMEOUT_MS,
)

test(
  "the conversation is free again after every ending, so a second reading runs in it",
  async () => {
    const { root, api, planner } = await readerFor()
    const sessionId = crypto.randomUUID()
    api.itemReplies.push('{"rejected":"first declines"}', "none", "none", "none", "none")
    expect((await read(planner, itemWithParts(), { sessionId }).settled).kind).toBe("declined")
    expect((await read(planner, itemWithParts(), { sessionId }).settled).kind).toBe("failed")
    const controller = new AbortController()
    controller.abort(new Error("stopped before it began"))
    expect(
      (await read(planner, itemWithParts(), { sessionId, signal: controller.signal }).settled).kind,
    ).toBe("stopped")
    const ready = await read(planner, itemWithParts(), { sessionId }).settled
    expect(ready.kind).toBe("ready")
    expect((await listPlanningRecords(root)).map((record) => record.branch)).toEqual([
      "plans/item-abc12",
    ])
  },
  TEST_TIMEOUT_MS,
)

test("a reading is refused at once while the conversation already plans", async () => {
  const { api, planner } = await readerFor()
  const sessionId = crypto.randomUUID()
  const started = Promise.withResolvers<void>()
  api.partStarted = () => {
    started.resolve()
    return new Promise(noop)
  }
  const controller = new AbortController()
  const first = read(planner, itemWithParts(), { sessionId, signal: controller.signal })
  await within(started.promise, "a task reader's start", STEP_WAIT_MS)
  expect(() => read(planner, itemWithParts(), { sessionId })).toThrow("planning is already active")
  controller.abort(new Error("done"))
  await first.settled
})

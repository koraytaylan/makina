/** A tracker item read end to end through the planning host: readers, the host-written record, and every ending. */
import { expect, test } from "bun:test"
import { noop } from "@makina/core/noop.ts"
import { listPlanningRecords } from "@makina/core/planningRecords.ts"
import { STEP_WAIT_MS, within } from "@makina/core/test/timing.ts"
import {
  ITEM_REPLY,
  ITEM_TITLE,
  itemWithParts,
  nothingLeft,
  partReply,
  read,
  readerFor,
  registerReadingHooks,
  TASK_TITLE_PREFIX,
  TEST_TIMEOUT_MS,
} from "./itemReadingFixture.ts"

registerReadingHooks()

const TASK_202_DECLINED = /task 202.*no such module/u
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
  "a part reader that rejects declines the item, naming its task, and leaves nothing",
  async () => {
    const { root, api, planner } = await readerFor()
    api.partReplies.set("202", ['{"rejected":"no such module"}'])
    const run = read(planner, itemWithParts())
    const outcome = await run.settled
    expect(outcome).toEqual({
      kind: "declined",
      cause: expect.stringMatching(TASK_202_DECLINED),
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
  "a reply that stays malformed after its one correction fails the reading and leaves nothing",
  async () => {
    const { root, api, planner } = await readerFor()
    api.itemReplies.push("no json at all", "still none")
    const outcome = await read(planner, itemWithParts()).settled
    expect(outcome).toEqual({ kind: "failed", cause: expect.stringContaining("item reader") })
    expect(
      api.prompts.filter((text) => text.startsWith("Format correction only, not a new reading")),
    ).toHaveLength(1)
    expect(await nothingLeft(root)).toEqual(NOTHING)
  },
  TEST_TIMEOUT_MS,
)

test(
  "a correction may not turn a rejection into a reading",
  async () => {
    const { root, api, planner } = await readerFor()
    api.itemReplies.push('{"rejected":"no","notes":"x"}', JSON.stringify(ITEM_REPLY))
    const outcome = await read(planner, itemWithParts()).settled
    expect(outcome).toEqual({
      kind: "failed",
      cause: expect.stringContaining("discarded a rejection"),
    })
    expect(await nothingLeft(root)).toEqual(NOTHING)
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
  "a dependency cycle fails the reading naming the keys, and leaves nothing",
  async () => {
    const { root, api, planner } = await readerFor()
    api.partReplies.set("201", [partReply("src/a.ts", { dependsOn: ["202"] })])
    const outcome = await read(planner, itemWithParts()).settled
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
    // The reader's reply is well formed, but a toolchain no login PATH resolves is refused by the plan's own validation.
    api.itemReplies.push(
      JSON.stringify({ ...ITEM_REPLY, toolchains: ["git", "no-such-program-for-reading"] }),
    )
    const outcome = await read(planner, itemWithParts()).settled
    expect(outcome).toEqual({
      kind: "failed",
      cause: expect.stringContaining("no-such-program-for-reading"),
    })
    expect(await nothingLeft(root)).toEqual(NOTHING)
  },
  TEST_TIMEOUT_MS,
)

test(
  "the conversation is free again after every ending, so a second reading runs in it",
  async () => {
    const { root, api, planner } = await readerFor()
    const sessionId = crypto.randomUUID()
    api.itemReplies.push('{"rejected":"first declines"}', "none", "none")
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

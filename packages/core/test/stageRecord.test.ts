/**
 * A run's stage record: what one event leaves in it, its bounds, and the file a recorder
 * writes and a view reads back.
 */

import { expect, test } from "bun:test"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import process from "node:process"
import { factoryDir } from "../src/checkpoint.ts"
import type { TaskStageEvent } from "../src/factoryTypes.ts"
import {
  MAX_RECENT_STAGES,
  MAX_STAGE_CARDS,
  MAX_STAGE_TEXT_CHARACTERS,
  readStageRecord,
  recordedStage,
  type StageRecord,
  stageRecorder,
  stageRecordPath,
} from "../src/stageRecord.ts"
import { MAX_TASK_LOG_CHARACTERS } from "../src/taskLog.ts"
import { scratchDirectories } from "./execution.ts"
import { within } from "./timing.ts"

const scratch = scratchDirectories("makina-stage-record-")

const PLAN = "0001-add-widget"

const EMPTY: StageRecord = { cards: {}, recent: [] }

/** When the fixture's first event began; later events follow it by their index. */
const FIRST_AT = 1000

const POLL_INTERVAL_MS = 5

/** A stage event of the fixture plan in `root`. */
function stageEvent(root: string, fields: Partial<TaskStageEvent> = {}): TaskStageEvent {
  return { root, plan: PLAN, task: "widget", stage: "develop", at: FIRST_AT, ...fields }
}

/** The record after `count` events, each of its own task `task-<index>`. */
function recordOfTasks(count: number): StageRecord {
  return Array.from({ length: count }, (_, index) => index).reduce(
    (record, index) =>
      recordedStage(record, stageEvent("/run", { task: `task-${index}`, at: FIRST_AT + index })),
    EMPTY,
  )
}

/** The run's record once `holds` of it, read until then; the caller bounds the wait. */
async function recordWhen(
  root: string,
  holds: (record: StageRecord) => boolean,
): Promise<StageRecord> {
  const record = await readStageRecord(root, PLAN)
  if (record && holds(record)) {
    return record
  }
  await Bun.sleep(POLL_INTERVAL_MS)
  return recordWhen(root, holds)
}

test("an event replaces its task's card and is appended to the recent events", () => {
  const first = recordedStage(
    EMPTY,
    stageEvent("/run", { note: "round 1 of 3", model: "fake/developer" }),
  )
  expect(first).toEqual({
    cards: {
      widget: {
        stage: "develop",
        at: FIRST_AT,
        note: "round 1 of 3",
        model: "fake/developer",
        log: [{ kind: "stage", text: "develop · round 1 of 3", at: FIRST_AT }],
      },
    },
    recent: [
      {
        task: "widget",
        stage: "develop",
        at: FIRST_AT,
        note: "round 1 of 3",
        model: "fake/developer",
      },
    ],
  })
  const second = recordedStage(first, stageEvent("/run", { stage: "gates", at: FIRST_AT + 1 }))
  // The new card carries no note or model of the stage it replaced, but its log keeps both stages.
  expect(second.cards).toEqual({
    widget: {
      stage: "gates",
      at: FIRST_AT + 1,
      log: [
        { kind: "stage", text: "develop · round 1 of 3", at: FIRST_AT },
        { kind: "stage", text: "gates", at: FIRST_AT + 1 },
      ],
    },
  })
  expect(second.recent).toEqual([
    {
      task: "widget",
      stage: "develop",
      at: FIRST_AT,
      note: "round 1 of 3",
      model: "fake/developer",
    },
    { task: "widget", stage: "gates", at: FIRST_AT + 1 },
  ])
  // The record it was given is left as it was.
  expect(Object.keys(first.cards)).toEqual(["widget"])
  expect(first.recent).toHaveLength(1)
})

test("a record keeps only the newest recent events, oldest first", () => {
  const overflow = 3
  const record = recordOfTasks(MAX_RECENT_STAGES + overflow)
  expect(record.recent).toHaveLength(MAX_RECENT_STAGES)
  expect(record.recent.map((moment) => moment.task)).toEqual(
    Array.from({ length: MAX_RECENT_STAGES }, (_, index) => `task-${index + overflow}`),
  )
})

test("a record keeps only the cards reported last, and a card reported again counts as last", () => {
  const full = recordOfTasks(MAX_STAGE_CARDS)
  expect(Object.keys(full.cards)).toHaveLength(MAX_STAGE_CARDS)
  // The oldest card reports again, so the next new card drops the second oldest instead.
  const again = recordedStage(full, stageEvent("/run", { task: "task-0", stage: "review" }))
  const over = recordedStage(again, stageEvent("/run", { task: "one-more" }))
  const names = Object.keys(over.cards)
  expect(names).toHaveLength(MAX_STAGE_CARDS)
  expect(names).not.toContain("task-1")
  expect(names.slice(-2)).toEqual(["task-0", "one-more"])
  expect(over.cards["task-0"].stage).toBe("review")
})

test("a card's note and model are cut to the record's text bound, by code point", () => {
  const long = "é".repeat(MAX_STAGE_TEXT_CHARACTERS + 1)
  const record = recordedStage(EMPTY, stageEvent("/run", { note: long, model: long }))
  const kept = "é".repeat(MAX_STAGE_TEXT_CHARACTERS)
  const [logged] = record.cards.widget.log ?? []
  expect(record.cards.widget).toEqual({
    stage: "develop",
    at: FIRST_AT,
    note: kept,
    model: kept,
    log: [logged],
  })
  expect(record.recent[0]?.note).toBe(kept)
  expect([...logged.text]).toHaveLength(MAX_TASK_LOG_CHARACTERS)
})

test("a task's card keeps its newest log lines, and the recent events carry none", () => {
  const first = recordedStage(
    EMPTY,
    stageEvent("/run", { stage: "gate", logKind: "output", note: "lint · a" }),
  )
  const second = recordedStage(
    first,
    stageEvent("/run", { stage: "gate", logKind: "output", note: "lint · b", at: FIRST_AT + 1 }),
  )
  expect((second.cards.widget.log ?? []).map((entry) => entry.text)).toEqual([
    "lint · a",
    "lint · b",
  ])
  expect(second.recent.every((moment) => !("log" in moment))).toBe(true)
})

test("a card holding a log line of an unknown kind reads as no record", async () => {
  const root = await scratch()
  const path = stageRecordPath(root, PLAN)
  await mkdir(dirname(path), { recursive: true })
  const log = [{ kind: "shout", text: "x", at: FIRST_AT }]
  await writeFile(
    path,
    JSON.stringify({ cards: { widget: { stage: "gate", at: FIRST_AT, log } }, recent: [] }),
  )
  expect(await readStageRecord(root, PLAN)).toBeUndefined()
})

test("a recorder writes the record a reader reads back, in the order the events arrived", async () => {
  const root = await scratch()
  const logs: string[] = []
  const record = stageRecorder((message) => logs.push(message))
  record(stageEvent(root, { note: "round 1 of 3", model: "fake/developer" }))
  record(stageEvent(root, { stage: "gates", at: FIRST_AT + 1 }))
  const read = await within(
    recordWhen(root, (value) => value.recent.length > 1),
    "both stage events to be recorded",
  )
  expect(read).toEqual({
    cards: {
      widget: {
        stage: "gates",
        at: FIRST_AT + 1,
        log: [
          { kind: "stage", text: "develop · round 1 of 3", at: FIRST_AT },
          { kind: "stage", text: "gates", at: FIRST_AT + 1 },
        ],
      },
    },
    recent: [
      {
        task: "widget",
        stage: "develop",
        at: FIRST_AT,
        note: "round 1 of 3",
        model: "fake/developer",
      },
      { task: "widget", stage: "gates", at: FIRST_AT + 1 },
    ],
    writer: { pid: process.pid, startedAt: expect.any(Number) },
  })
  expect(logs).toEqual([])
})

test("a second recorder adds to the record its predecessor left", async () => {
  const root = await scratch()
  stageRecorder(() => undefined)(stageEvent(root))
  await within(
    recordWhen(root, (value) => value.recent.length > 0),
    "the first recorder's event to be recorded",
  )
  // A reloaded host starts a new recorder over the same run.
  stageRecorder(() => undefined)(stageEvent(root, { task: "gadget", at: FIRST_AT + 1 }))
  const read = await within(
    recordWhen(root, (value) => value.recent.length > 1),
    "the second recorder's event to be recorded",
  )
  expect(read).toEqual({
    cards: {
      widget: {
        stage: "develop",
        at: FIRST_AT,
        log: [{ kind: "stage", text: "develop", at: FIRST_AT }],
      },
      gadget: {
        stage: "develop",
        at: FIRST_AT + 1,
        log: [{ kind: "stage", text: "develop", at: FIRST_AT + 1 }],
      },
    },
    recent: [
      { task: "widget", stage: "develop", at: FIRST_AT },
      { task: "gadget", stage: "develop", at: FIRST_AT + 1 },
    ],
    writer: { pid: process.pid, startedAt: expect.any(Number) },
  })
})

test("a run with no record file reads as no record", async () => {
  expect(await readStageRecord(await scratch(), PLAN)).toBeUndefined()
})

test.each([
  { name: "text that is not JSON", text: "not a record" },
  { name: "a value that is not an object", text: "[]" },
  { name: "cards that are not an object", text: JSON.stringify({ cards: [], recent: [] }) },
  { name: "recent events that are not a list", text: JSON.stringify({ cards: {}, recent: {} }) },
  {
    name: "a card with no stage",
    text: JSON.stringify({ cards: { widget: { at: FIRST_AT } }, recent: [] }),
  },
  {
    name: "a card whose note is not text",
    text: JSON.stringify({
      cards: { widget: { stage: "develop", at: FIRST_AT, note: 1 } },
      recent: [],
    }),
  },
  {
    name: "a recent event that names no task",
    text: JSON.stringify({ cards: {}, recent: [{ stage: "develop", at: FIRST_AT }] }),
  },
])("a file holding $name reads as no record", async ({ text }) => {
  const root = await scratch()
  const path = stageRecordPath(root, PLAN)
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, text)
  expect(await readStageRecord(root, PLAN)).toBeUndefined()
})

test("a write that fails is logged, not thrown, and leaves what was there untouched", async () => {
  const root = await scratch()
  // The run's directory cannot be made: a file stands where its parent belongs.
  const blocker = factoryDir(root)
  await mkdir(dirname(blocker), { recursive: true })
  await writeFile(blocker, "not a directory")
  const logged = Promise.withResolvers<string>()
  const record = stageRecorder(logged.resolve)
  expect(() => record(stageEvent(root))).not.toThrow()
  const message = await within(logged.promise, "the failed stage write to be logged")
  expect(message).toStartWith(`makina could not record a stage of ${PLAN}: `)
  expect(message.length).toBeGreaterThan(`makina could not record a stage of ${PLAN}: `.length)
  expect(await readFile(blocker, "utf8")).toBe("not a directory")
  expect(await Bun.file(join(blocker, PLAN)).exists()).toBe(false)
})

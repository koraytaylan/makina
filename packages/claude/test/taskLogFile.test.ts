/**
 * A task's full log file: what a stage listener appends, its bounds, the refusal of a file this
 * module did not write, and the reader a detail view uses.
 */

import { expect, test } from "bun:test"
import { copyFile, mkdir, readFile, stat, writeFile } from "node:fs/promises"
import { basename, dirname, join } from "node:path"
import type { TaskStageEvent } from "@makina/core/factoryTypes.ts"
import { pathPresent } from "@makina/core/fsPath.ts"
import { sha256Hex } from "@makina/core/sha256.ts"
import { MAX_TASK_LOG_FILE_CHARACTERS } from "@makina/core/taskLog.ts"
import {
  MAX_TASK_LOG_FILE_LINES,
  readTaskLog,
  TASK_LOG_SEGMENT_LINES,
  taskLogPath,
  taskLogRecorder,
  taskLogSegmentPath,
} from "@makina/core/taskLogFile.ts"
import { scratchDirectories } from "@makina/core/test/execution.ts"
import { pollUntil, within } from "@makina/core/test/timing.ts"
import { createClaudeHost } from "../src/host.ts"
import { engineConfig } from "./claudeLifecycleFixtures.ts"

const scratch = scratchDirectories("makina-task-log-file-")

const PLAN = "0001-add-widget"

const FIRST_AT = 1000

/** Characters a gate's output line holds past the file bound in the test that checks it. */
const OVER_BOUND = 50

/** Log lines the test that checks the order of a task's events records. */
const ORDERED_EVENTS = 3

const POLL_INTERVAL_MS = 5

/** Polls for a refusal to be logged, at {@link POLL_INTERVAL_MS} each. */
const REFUSAL_ATTEMPTS = 400

function event(root: string, fields: Partial<TaskStageEvent> = {}): TaskStageEvent {
  return { root, plan: PLAN, task: "widget", stage: "gate", at: FIRST_AT, ...fields }
}

/** The task's log once `holds` of it, read until then; the caller bounds the wait. */
async function logWhen(
  root: string,
  task: string,
  holds: (lines: NonNullable<Awaited<ReturnType<typeof readTaskLog>>>) => boolean,
): Promise<NonNullable<Awaited<ReturnType<typeof readTaskLog>>>> {
  const lines = await readTaskLog(root, PLAN, task)
  if (lines !== undefined && holds(lines)) {
    return lines
  }
  await Bun.sleep(POLL_INTERVAL_MS)
  return logWhen(root, task, holds)
}

test("an absent task has no log to read", async () => {
  const root = await scratch()
  expect(await readTaskLog(root, PLAN, "widget")).toBeUndefined()
})

test("recorders share the submission order of one task's events", async () => {
  const root = await scratch()
  const logs: string[] = []
  const record = taskLogRecorder((message) => logs.push(message))
  record(event(root, { stage: "develop", note: "round 1 of 3" }))
  taskLogRecorder((message) => logs.push(message))(
    event(root, { stage: "gate", note: "lint · 3 errors", logKind: "output", at: FIRST_AT + 1 }),
  )
  record(
    event(root, {
      stage: "gate",
      note: "queued, test",
      logKind: "queued",
      at: FIRST_AT + ORDERED_EVENTS - 1,
    }),
  )
  const lines = await within(
    logWhen(root, "widget", (value) => value.length >= ORDERED_EVENTS),
    "all three events to be logged",
  )
  expect(lines).toEqual([
    { kind: "stage", text: "develop · round 1 of 3", at: FIRST_AT },
    { kind: "output", text: "lint · 3 errors", at: FIRST_AT + 1 },
    { kind: "queued", text: "queued, test", at: FIRST_AT + 2 },
  ])
  expect(logs).toEqual([])
})

test("a gate's output line keeps more of its text than a card shows, and no more than the file bound", async () => {
  const root = await scratch()
  const output = "e".repeat(MAX_TASK_LOG_FILE_CHARACTERS + OVER_BOUND)
  taskLogRecorder(() => undefined)(event(root, { note: output, logKind: "output" }))
  const [line] = await within(
    logWhen(root, "widget", (value) => value.length === 1),
    "the output line to be logged",
  )
  expect(line?.text).toHaveLength(MAX_TASK_LOG_FILE_CHARACTERS)
})

test("each task keeps its own log file", async () => {
  const root = await scratch()
  const record = taskLogRecorder(() => undefined)
  record(event(root, { task: "widget", note: "a" }))
  record(event(root, { task: "gadget", note: "b", at: FIRST_AT + 1 }))
  const widget = await within(
    logWhen(root, "widget", (value) => value.length === 1),
    "the widget's log to be written",
  )
  const gadget = await within(
    logWhen(root, "gadget", (value) => value.length === 1),
    "the gadget's log to be written",
  )
  expect(widget.map((line) => line.text)).toEqual(["gate · a"])
  expect(gadget.map((line) => line.text)).toEqual(["gate · b"])
})

test("a log file is named by its task, and by a hash when the id is no safe file name", async () => {
  const root = await scratch()
  expect(basename(taskLogPath(root, PLAN, "widget"))).toBe("widget.json")
  expect(basename(taskLogPath(root, PLAN, "../widget"))).toBe(`${sha256Hex("../widget")}.json`)
})

test("a hashed log an earlier version left is read, carried into the named file and removed", async () => {
  const root = await scratch()
  const path = taskLogPath(root, PLAN, "widget")
  const hashed = join(dirname(path), `${sha256Hex("widget")}.json`)
  const line = { kind: "stage", text: "old", at: FIRST_AT } as const
  await mkdir(dirname(path), { recursive: true })
  await writeFile(hashed, JSON.stringify({ task: "widget", lines: [line] }))
  expect(await readTaskLog(root, PLAN, "widget")).toEqual([line])
  taskLogRecorder(() => undefined)(event(root, { note: "newest" }))
  const lines = await within(
    logWhen(root, "widget", (value) => value.length === 2),
    "the newest line to join the old one",
  )
  expect(lines.map((entry) => entry.text)).toEqual(["old", "gate · newest"])
  const removed = await pollUntil(async () => !(await pathPresent(hashed)), {
    attempts: REFUSAL_ATTEMPTS,
    intervalMs: POLL_INTERVAL_MS,
  })
  expect(removed).toBe(true)
  expect(JSON.parse(await readFile(path, "utf8")).lines).toHaveLength(2)
})

test("a full log rolls its old history out of the tail and keeps exactly its newest lines", async () => {
  const root = await scratch()
  const path = taskLogPath(root, PLAN, "widget")
  const older = Array.from({ length: MAX_TASK_LOG_FILE_LINES }, (_, index) => ({
    kind: "stage",
    text: `old ${index}`,
    at: FIRST_AT,
  }))
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, JSON.stringify({ task: "widget", lines: older }))
  taskLogRecorder(() => undefined)(event(root, { note: "newest" }))
  const lines = await within(
    logWhen(root, "widget", (value) => value.at(-1)?.text === "gate · newest"),
    "the newest line to be logged",
  )
  expect(lines).toHaveLength(MAX_TASK_LOG_FILE_LINES)
  expect(lines[0]?.text).toBe("old 1")
  expect((await readFile(path, "utf8")).includes(`old ${MAX_TASK_LOG_FILE_LINES - 1}`)).toBe(false)
  const first = taskLogSegmentPath(path, 0)
  const second = taskLogSegmentPath(path, 1)
  const archived = await stat(second)
  const reload = taskLogRecorder(() => undefined)
  reload(event(root, { note: "after reload" }))
  const reloaded = await within(
    logWhen(root, "widget", (value) => value.at(-1)?.text === "gate · after reload"),
    "the reloaded recorder to append to the retained history",
  )
  expect(reloaded).toHaveLength(MAX_TASK_LOG_FILE_LINES)
  expect(reloaded[0]?.text).toBe("old 2")
  expect(reloaded.at(-2)?.text).toBe("gate · newest")

  for (let index = 2; index <= TASK_LOG_SEGMENT_LINES; index += 1) {
    reload(event(root, { note: `added ${index}`, at: FIRST_AT - index }))
  }
  const rotated = await within(
    logWhen(
      root,
      "widget",
      (value) => value.at(-1)?.text === `gate · added ${TASK_LOG_SEGMENT_LINES}`,
    ),
    "enough additions to age out the first segment",
  )
  expect(rotated).toHaveLength(MAX_TASK_LOG_FILE_LINES)
  expect(rotated[0]?.text).toBe(`old ${TASK_LOG_SEGMENT_LINES + 1}`)
  expect((await stat(second)).ino).toBe(archived.ino)
  const removed = await pollUntil(async () => !(await pathPresent(first)), {
    attempts: REFUSAL_ATTEMPTS,
    intervalMs: POLL_INTERVAL_MS,
  })
  expect(removed).toBe(true)
})

test("rotation reuses a complete segment whose tail publication was interrupted", async () => {
  const root = await scratch()
  const path = taskLogPath(root, PLAN, "widget")
  const record = taskLogRecorder(() => undefined)
  for (let index = 0; index < TASK_LOG_SEGMENT_LINES; index += 1) {
    record(event(root, { note: `line ${index}` }))
  }
  const previous = await within(
    logWhen(root, "widget", (value) => value.length === TASK_LOG_SEGMENT_LINES),
    "the tail to fill",
  )
  const segment = taskLogSegmentPath(path, 0)
  await copyFile(path, segment)
  const archived = await stat(segment)
  expect(await readTaskLog(root, PLAN, "widget")).toEqual(previous)

  taskLogRecorder(() => undefined)(event(root, { note: "resumed" }))
  const reloaded = await within(
    logWhen(root, "widget", (value) => value.at(-1)?.text === "gate · resumed"),
    "rotation to resume",
  )
  expect(reloaded.slice(0, -1)).toEqual([...previous])
  expect((await stat(segment)).ino).toBe(archived.ino)
})

test("rotation refuses a foreign file at the segment path and leaves the log intact", async () => {
  const root = await scratch()
  const path = taskLogPath(root, PLAN, "widget")
  const segment = taskLogSegmentPath(path, 0)
  const lines = Array.from({ length: TASK_LOG_SEGMENT_LINES }, () => ({
    kind: "stage" as const,
    text: "existing",
    at: FIRST_AT,
  }))
  const original = JSON.stringify({ task: "widget", lines })
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, original)
  await writeFile(segment, "keep")
  const logs: string[] = []
  taskLogRecorder((message) => logs.push(message))(event(root, { note: "refused" }))
  expect(
    await pollUntil(() => logs.length > 0, {
      attempts: REFUSAL_ATTEMPTS,
      intervalMs: POLL_INTERVAL_MS,
    }),
  ).toBe(true)
  expect(logs[0]).toContain(`${segment} is not a task log this module wrote`)
  expect(await readFile(path, "utf8")).toBe(original)
  expect(await readFile(segment, "utf8")).toBe("keep")
  expect(await readTaskLog(root, PLAN, "widget")).toEqual(lines)
})

test("a file that is not a task log is refused and never overwritten", async () => {
  const root = await scratch()
  const path = taskLogPath(root, PLAN, "widget")
  await mkdir(dirname(path), { recursive: true })
  const foreign = JSON.stringify({ task: "someone-else", lines: [] })
  await writeFile(path, foreign)
  const logs: string[] = []
  taskLogRecorder((message) => logs.push(message))(event(root, { note: "lint" }))
  const reported = await pollUntil(() => logs.length > 0, {
    attempts: REFUSAL_ATTEMPTS,
    intervalMs: POLL_INTERVAL_MS,
  })
  expect(reported).toBe(true)
  expect(logs[0]).toContain("is not a task log this module wrote")
  expect(await readFile(path, "utf8")).toBe(foreign)
  expect(await readTaskLog(root, PLAN, "widget")).toBeUndefined()
})

test("the Claude host writes every task stage into that task's full log", async () => {
  const root = await scratch()
  const { host } = createClaudeHost(engineConfig("/repo"))
  expect(host.onTaskStage).toBeDefined()
  host.onTaskStage?.(event(root, { stage: "develop", note: "round 1", at: FIRST_AT }))
  const logged = await pollUntil(
    async () => (await readTaskLog(root, PLAN, "widget"))?.length === 1,
    { attempts: REFUSAL_ATTEMPTS, intervalMs: POLL_INTERVAL_MS },
  )
  expect(logged).toBe(true)
  expect(await readTaskLog(root, PLAN, "widget")).toEqual([
    { kind: "stage", text: "develop · round 1", at: FIRST_AT },
  ])
})

test("normal appends to a named log file leave a stray file at the hashed path untouched", async () => {
  const root = await scratch()
  const path = taskLogPath(root, PLAN, "widget")
  const hashed = join(dirname(path), `${sha256Hex("widget")}.json`)
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, JSON.stringify({ task: "widget", lines: [] }))
  await writeFile(hashed, "keep")
  taskLogRecorder(() => undefined)(event(root, { note: "next" }))
  await within(
    logWhen(root, "widget", (value) => value.length === 1),
    "append to settle",
  )
  expect(await readFile(hashed, "utf8")).toBe("keep")
})

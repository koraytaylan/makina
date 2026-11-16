/** A task card's log: the line each stage event adds, its bounds, and the newest lines a card draws. */
import { expect, test } from "bun:test"
import {
  appendTaskLog,
  MAX_CARD_LOG_LINES,
  MAX_TASK_LOG_CHARACTERS,
  MAX_TASK_LOG_LINES,
  shownTaskLog,
  type TaskLogLine,
  taskLogLineOf,
} from "../src/taskLog.ts"

const AT = 1000

/** A log line of `kind` whose text is `text`. */
function line(text: string, kind: TaskLogLine["kind"] = "stage"): TaskLogLine {
  return { kind, text, at: AT }
}

test("a stage event's line names its stage and note, and a stage without a note names only the stage", () => {
  expect(taskLogLineOf({ stage: "develop", note: "round 2", at: AT })).toEqual(
    line("develop · round 2"),
  )
  expect(taskLogLineOf({ stage: "develop", at: AT })).toEqual(line("develop"))
})

test("a gate's output and queued lines keep their own text and kind", () => {
  expect(
    taskLogLineOf({ stage: "gate", note: "lint: eslint · 3 errors", logKind: "output", at: AT }),
  ).toEqual(line("lint: eslint · 3 errors", "output"))
  expect(taskLogLineOf({ stage: "gate", note: "queued, test", logKind: "queued", at: AT })).toEqual(
    line("queued, test", "queued"),
  )
})

test("a line's text is bounded by code point", () => {
  const text = "é".repeat(MAX_TASK_LOG_CHARACTERS + 10)
  const kept = taskLogLineOf({ stage: "gate", note: text, logKind: "output", at: AT }).text
  expect([...kept]).toHaveLength(MAX_TASK_LOG_CHARACTERS)
})

/** How many lines past a bound each over-long fixture log runs. */
const OVERFLOW_LINES = 3

test("a log keeps only its newest lines, oldest first", () => {
  const log = Array.from({ length: MAX_TASK_LOG_LINES + OVERFLOW_LINES }, (_, index) =>
    line(`${index}`),
  )
  const kept = log.reduce<readonly TaskLogLine[]>((lines, next) => appendTaskLog(lines, next), [])
  expect(kept).toHaveLength(MAX_TASK_LOG_LINES)
  expect(kept[0]?.text).toBe(`${OVERFLOW_LINES}`)
  expect(kept.at(-1)?.text).toBe(`${MAX_TASK_LOG_LINES + OVERFLOW_LINES - 1}`)
})

test("a card draws the newest lines only, at most its line bound", () => {
  const log = Array.from({ length: MAX_CARD_LOG_LINES + OVERFLOW_LINES }, (_, index) =>
    line(`${index}`),
  )
  const shown = shownTaskLog(log)
  expect(shown.map((entry) => entry.text)).toEqual(
    Array.from({ length: MAX_CARD_LOG_LINES }, (_, index) => `${index + OVERFLOW_LINES}`),
  )
  expect(shownTaskLog(undefined)).toEqual([])
})

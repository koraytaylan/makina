/** The work card's shape: what it keeps, and every way a card read back from disk is refused. */
import { expect, test } from "bun:test"
import {
  MAX_WORK_KEY_CHARACTERS,
  MAX_WORK_LEFT,
  MAX_WORK_NOTE_CHARACTERS,
  MAX_WORK_ROWS,
  MAX_WORK_STAGE_CHARACTERS,
  MAX_WORK_TEXT_CHARACTERS,
  workCardIssue,
} from "../src/workCardShape.ts"
import { sampleCard, sampleRow } from "./workCardFixture.ts"

/** The card with one field replaced by a value the shape must refuse. */
function broken(field: string, value: unknown): unknown {
  return { ...sampleCard(), [field]: value }
}

test("a sound card, with its optional fields and its left-out sub-items, is accepted", () => {
  expect(workCardIssue(sampleCard())).toBeUndefined()
  const full = sampleCard({
    note: "3 tasks",
    model: "provider/model",
    rows: [
      sampleRow("task:201", {
        note: "2 files",
        startedAt: 1,
        endedAt: 2,
        fresh: true,
        again: true,
      }),
    ],
    left: [{ key: "202", title: "", reason: "superseded" }],
  })
  expect(workCardIssue(full)).toBeUndefined()
})

test("a card that is not an object, or holds an unknown key, is refused", () => {
  expect(workCardIssue(undefined)).toBe("work card is not an object")
  expect(workCardIssue([sampleCard()])).toBe("work card is not an object")
  expect(workCardIssue({ ...sampleCard(), extra: 1 })).toBe('work card has the unknown key "extra"')
})

test("a missing required field and a field of the wrong kind are named", () => {
  const { stage: _stage, ...withoutStage } = sampleCard()
  expect(workCardIssue(withoutStage)).toBe("work card.stage is missing")
  expect(workCardIssue(broken("kind", "run"))).toBe("work card.kind is not a card kind")
  expect(workCardIssue(broken("startedAt", "yesterday"))).toBe(
    "work card.startedAt is not a timestamp",
  )
  expect(workCardIssue(broken("startedAt", Number.NaN))).toBe(
    "work card.startedAt is not a timestamp",
  )
  expect(workCardIssue(broken("rows", "none"))).toBe("work card.rows is not a list")
  expect(workCardIssue(broken("writer", "me"))).toBe("work card.writer is not an object")
})

test("a text that is empty, too long or on more than one line is refused", () => {
  expect(workCardIssue(broken("id", ""))).toBe("work card.id is not a short line")
  expect(workCardIssue(broken("stage", "x".repeat(MAX_WORK_STAGE_CHARACTERS + 1)))).toBe(
    "work card.stage is not a stage",
  )
  expect(workCardIssue(broken("title", "x".repeat(MAX_WORK_TEXT_CHARACTERS + 1)))).toBe(
    "work card.title is not a line",
  )
  expect(workCardIssue(broken("title", "two\nlines"))).toBe("work card.title is not a line")
  expect(workCardIssue(broken("note", "two lines"))).toBe("work card.note is not a line")
  expect(workCardIssue(broken("note", "x".repeat(MAX_WORK_NOTE_CHARACTERS + 1)))).toBe(
    "work card.note is not a line",
  )
  expect(workCardIssue(broken("item", "k".repeat(MAX_WORK_KEY_CHARACTERS + 1)))).toBe(
    "work card.item is not an item key",
  )
  // An item's title may be empty; nothing else may.
  expect(workCardIssue(broken("title", ""))).toBeUndefined()
})

test("a row with an unknown key, a bad state or a flag that is not true is refused", () => {
  const row = sampleRow("task:201")
  expect(workCardIssue(sampleCard({ rows: [{ ...row, extra: 1 } as never] }))).toBe(
    'work card.rows[0] has the unknown key "extra"',
  )
  expect(workCardIssue(sampleCard({ rows: [{ ...row, state: "stopped" } as never] }))).toBe(
    "work card.rows[0].state is not a row state",
  )
  expect(workCardIssue(sampleCard({ rows: [{ ...row, again: false } as never] }))).toBe(
    "work card.rows[0].again is not true",
  )
  expect(workCardIssue(sampleCard({ rows: [{ ...row, note: "a\nb" }] }))).toBe(
    "work card.rows[0].note is not a line",
  )
  expect(workCardIssue(sampleCard({ rows: ["task:201" as never] }))).toBe(
    "work card.rows[0] is not an object",
  )
})

test("a card with more rows than the bound, or one row id twice, is refused", () => {
  const rows = Array.from({ length: MAX_WORK_ROWS + 1 }, (_, index) => sampleRow(`task:${index}`))
  expect(workCardIssue(sampleCard({ rows }))).toBe(
    `work card.rows is not a list of at most ${MAX_WORK_ROWS} entries`,
  )
  expect(workCardIssue(sampleCard({ rows: rows.slice(0, MAX_WORK_ROWS) }))).toBeUndefined()
  expect(workCardIssue(sampleCard({ rows: [sampleRow("task:1"), sampleRow("task:1")] }))).toBe(
    "work card.rows holds one id twice",
  )
})

test("left-out sub-items are bounded, well formed and kept by a reading only", () => {
  const left = Array.from({ length: MAX_WORK_LEFT + 1 }, (_, index) => ({
    key: String(index),
    title: "T",
    reason: "R",
  }))
  expect(workCardIssue(sampleCard({ left }))).toBe(
    `work card.left is not a list of at most ${MAX_WORK_LEFT} entries`,
  )
  expect(workCardIssue(sampleCard({ left: [{ key: "1", title: "T" } as never] }))).toBe(
    "work card.left[0].reason is missing",
  )
  expect(workCardIssue(sampleCard({ left: [{ key: "1", title: "T", reason: "a\nb" }] }))).toBe(
    "work card.left[0].reason is not a line",
  )
  expect(
    workCardIssue(sampleCard({ kind: "planning", left: [{ key: "1", title: "T", reason: "R" }] })),
  ).toBe("work card.left is kept by a reading only")
})

test("a writer needs a process id of at least 1 and a start time", () => {
  expect(workCardIssue(sampleCard({ writer: { pid: 0, startedAt: 1 } }))).toBe(
    "work card.writer.pid is not a process id",
  )
  expect(workCardIssue(sampleCard({ writer: { pid: 4, startedAt: -1 } }))).toBe(
    "work card.writer.startedAt is not a timestamp",
  )
  expect(workCardIssue({ ...sampleCard(), writer: { pid: 4, startedAt: 1, extra: 1 } })).toBe(
    'work card.writer has the unknown key "extra"',
  )
})

/** The title a left-out sub-item keeps in its intake record's reasons: taken from the item as read, bounded, optional. */

import { expect, test } from "bun:test"
import { leftReasonsOf, MAX_LEFT_REASON_TITLE_CHARACTERS } from "../src/intakeLeftReasons.ts"
import { intakeRecordIssue } from "../src/intakeRecordShape.ts"
import { sha256Hex } from "../src/sha256.ts"
import { JIRA } from "./intakeFixture.ts"

const RECORD = {
  ...JIRA,
  key: "ABC-12",
  url: "https://example.invalid/browse/ABC-12",
  title: "Add math",
  digest: sha256Hex("item"),
  state: "approved",
  attempts: 1,
  branch: "plans/math",
  plans: ["0001-math-core"],
  left: ["ABC-13"],
}

/** A record whose one left-out sub-item has `entry` as its reason. */
function withReason(entry: Record<string, unknown>): unknown {
  return JSON.parse(JSON.stringify({ ...RECORD, leftReasons: [entry] }))
}

test("a left-out sub-item keeps the title the item gave it, and one the item lacks keeps none", () => {
  const parts = [{ key: "133", title: "Legacy importer" }]
  expect(
    leftReasonsOf(
      [
        { key: "133", reason: "asks for a decision" },
        { key: "134", reason: "superseded" },
      ],
      parts,
    ),
  ).toEqual([
    { key: "133", reason: "asks for a decision", title: "Legacy importer" },
    { key: "134", reason: "superseded" },
  ])
})

test("a title is one bounded printable line, and a blank one is not kept", () => {
  const long = "t".repeat(MAX_LEFT_REASON_TITLE_CHARACTERS * 2)
  const [bounded, blank, lined] = leftReasonsOf(
    [
      { key: "1", reason: "r" },
      { key: "2", reason: "r" },
      { key: "3", reason: "r" },
    ],
    [
      { key: "1", title: long },
      { key: "2", title: " \n " },
      { key: "3", title: "a\nb" },
    ],
  )
  expect(bounded?.title?.length).toBeLessThanOrEqual(MAX_LEFT_REASON_TITLE_CHARACTERS)
  expect(blank).toEqual({ key: "2", reason: "r" })
  expect(lined?.title).not.toContain("\n")
})

test("the validator accepts a reason with and without a title", () => {
  expect(intakeRecordIssue(withReason({ key: "ABC-13", reason: "r" }))).toBeUndefined()
  expect(
    intakeRecordIssue(withReason({ key: "ABC-13", reason: "r", title: "Importer" })),
  ).toBeUndefined()
})

test.each([
  [{ key: "ABC-13", reason: "r", title: "" }],
  [{ key: "ABC-13", reason: "r", title: "a\nb" }],
  [{ key: "ABC-13", reason: "r", title: "t".repeat(MAX_LEFT_REASON_TITLE_CHARACTERS + 1) }],
  [{ key: "ABC-13", reason: "r", title: 7 }],
  [{ key: "ABC-13", reason: "r", name: "Importer" }],
  [{ key: "ABC-13", reason: "r", title: "Importer", extra: 1 }],
])("the validator refuses the reason %j", (entry) => {
  expect(intakeRecordIssue(withReason(entry))).toStartWith(
    "intake record.leftReasons is not a list",
  )
})

/** The reasons a record keeps for the sub-items a reading left out: the reader's words made safe, never empty. */

import { expect, test } from "bun:test"
import { leftReasonsOf, MAX_LEFT_REASON_CHARACTERS, NO_REASON } from "../src/intakeLeftReasons.ts"
import { intakeRecordIssue } from "../src/intakeRecordShape.ts"
import { sha256Hex } from "../src/sha256.ts"
import { JIRA } from "./intakeFixture.ts"

test("a reason is kept as it is when it is one short line", () => {
  expect(leftReasonsOf([{ key: "202", reason: "Superseded by 201." }])).toEqual([
    { key: "202", reason: "Superseded by 201." },
  ])
})

/** The control character that rings a terminal. */
const BELL = 7
/** A reason twice the bound. */
const OVERLONG = MAX_LEFT_REASON_CHARACTERS * 2

test("a reason of several lines or with control characters becomes one printable line", () => {
  const bell = String.fromCharCode(BELL)
  const [first] = leftReasonsOf([{ key: "202", reason: `first\nsecond${bell} third` }])
  expect(first?.reason).not.toContain("\n")
  expect(first?.reason).not.toContain(bell)
  expect(first?.reason).toContain("first")
  expect(first?.reason).toContain("third")
})

test("a reason past the bound is cut to it", () => {
  const [first] = leftReasonsOf([{ key: "202", reason: "x".repeat(OVERLONG) }])
  expect(first?.reason.length).toBeLessThanOrEqual(MAX_LEFT_REASON_CHARACTERS)
  expect(first?.reason.length).toBeGreaterThan(0)
})

test("a reason that is empty or only blank says that none was given", () => {
  expect(
    leftReasonsOf([
      { key: "1", reason: "" },
      { key: "2", reason: " \n " },
    ]),
  ).toEqual([
    { key: "1", reason: NO_REASON },
    { key: "2", reason: NO_REASON },
  ])
})

/** An approved record that names a left-out sub-item. */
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
}

test.each([
  [
    { ...RECORD, left: ["ABC-13"], leftReasons: [] },
    "intake record.leftReasons is not a list of 1 to 100 sub-item keys with their reasons",
  ],
  [
    { ...RECORD, left: ["ABC-13"], leftReasons: [{ key: "ABC-13" }] },
    "intake record.leftReasons is not a list of 1 to 100",
  ],
  [
    { ...RECORD, left: ["ABC-13"], leftReasons: [{ key: "ABC-13", reason: "a\nb" }] },
    "intake record.leftReasons is not a list of 1 to 100",
  ],
  [
    { ...RECORD, left: ["ABC-13"], leftReasons: [{ key: "ABC-13", reason: "" }] },
    "intake record.leftReasons is not a list of 1 to 100",
  ],
  [
    {
      ...RECORD,
      left: ["ABC-13"],
      leftReasons: [{ key: "ABC-13", reason: "r".repeat(MAX_LEFT_REASON_CHARACTERS + 1) }],
    },
    "intake record.leftReasons is not a list of 1 to 100",
  ],
  [
    { ...RECORD, left: ["ABC-13"], leftReasons: [{ key: "ABC-13", reason: "r", extra: 1 }] },
    "intake record.leftReasons is not a list of 1 to 100",
  ],
  [
    { ...RECORD, left: ["ABC-13"], leftReasons: [{ key: "ABC-14", reason: "r" }] },
    "intake record.leftReasons is not one reason for each key of left",
  ],
  [
    {
      ...RECORD,
      left: ["ABC-13", "ABC-14"],
      leftReasons: [{ key: "ABC-13", reason: "r" }],
    },
    "intake record.leftReasons is not one reason for each key of left",
  ],
  [
    {
      ...RECORD,
      left: ["ABC-13", "ABC-14"],
      leftReasons: [
        { key: "ABC-13", reason: "r" },
        { key: "ABC-13", reason: "r" },
      ],
    },
    "intake record.leftReasons is not one reason for each key of left",
  ],
  [
    { ...RECORD, leftReasons: [{ key: "ABC-13", reason: "r" }] },
    "intake record.leftReasons is not one reason for each key of left",
  ],
])("the record validator refuses %j", (value, issue) => {
  expect(intakeRecordIssue(JSON.parse(JSON.stringify(value)))).toStartWith(issue)
})

test("reasons that say why exactly the sub-items of left were left out are accepted", () => {
  expect(
    intakeRecordIssue({
      ...RECORD,
      left: ["ABC-13", "ABC-14"],
      leftReasons: [
        { key: "ABC-14", reason: "one" },
        { key: "ABC-13", reason: "two" },
      ],
    }),
  ).toBeUndefined()
})

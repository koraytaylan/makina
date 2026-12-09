/** The comments intake posts on a tracker item, word for word. */
import { expect, test } from "bun:test"
import {
  approvedComment,
  blockedComment,
  completionComment,
  type ItemFindings,
  MAX_LISTED,
  MAX_READING_COMMENT_CHARACTERS,
  partComment,
  RETAKEN_ON_CHANGE,
  readComment,
  TAKEN_COMMENT,
} from "../src/intakeComments.ts"
import type { TaskReading } from "../src/itemReadingTypes.ts"

const ROOT = "/work/repo"
const BRANCH = "plans/item-12"
const PLANS = ["0001-item-12"]
/** Entries past the listing bound. */
const EXTRA = 5
const ZERO_WIDTH_SPACE = "​"

const TASK: TaskReading = {
  key: "13",
  touches: ["src/add.ts", "test/add.test.ts"],
  checks: [{ name: "unit", command: "bun test test/add.test.ts" }],
  dependsOn: ["14", "ABC-15"],
  role: "architect",
  notes: "Mind the lockfile, @octocat.",
}

const FINDINGS: ItemFindings = {
  baseline: { name: "baseline", command: "bun run check" },
  checks: [
    { name: "types", command: "bunx tsc --noEmit" },
    { name: "tests", command: "bun test" },
  ],
  notes: "",
  parts: 2,
  plan: "item-12",
  branch: BRANCH,
  automatic: true,
}

test("a sub-item is told the files it changes, its proofs, what lands first, its shell and the reader's notes", () => {
  expect(partComment(ROOT, TASK)).toBe(
    [
      "What this sub-item needs before work starts, as read from it and from the repository:",
      "- Files it changes: `src/add.ts`, `test/add.test.ts`.",
      "- Checks that prove it: `bun test test/add.test.ts`.",
      "- It waits for these sub-items to land first: #14, ABC-15.",
      "- It needs a shell from the start.",
      `- Notes: Mind the lockfile, @${ZERO_WIDTH_SPACE}octocat.`,
    ].join("\n"),
  )
})

test("a sub-item's comment leaves out every part the reader had nothing to say about, and is none when nothing is left", () => {
  const bare: TaskReading = {
    key: "13",
    touches: [],
    checks: [],
    dependsOn: [],
    role: "developer",
    notes: " ",
  }
  expect(partComment(ROOT, bare)).toBeUndefined()
  expect(partComment(ROOT, { ...bare, touches: ["src/add.ts"] })).toBe(
    "What this sub-item needs before work starts, as read from it and from the repository:\n- Files it changes: `src/add.ts`.",
  )
})

test("every file and command in a comment is code that nothing in it can close, with a local path replaced", () => {
  const comment = partComment(ROOT, {
    ...TASK,
    touches: [`${ROOT}/src/a.ts`, "/Users/someone/b.ts", "odd`name.ts"],
    checks: [{ name: "x", command: "echo `date` @all" }],
    dependsOn: [],
    role: "developer",
    notes: "",
  })
  expect(comment).toContain("- Files it changes: `src/a.ts`, `<local path>`, ``odd`name.ts``.")
  expect(comment).toContain("- Checks that prove it: ``echo `date` @all``.")
})

test("a long list names the first entries and counts the rest, and no comment passes its bound", () => {
  const touches = Array.from({ length: MAX_LISTED + EXTRA }, (_unused, index) => `src/f${index}.ts`)
  const comment = partComment(ROOT, { ...TASK, touches })
  expect(comment).toContain("`src/f0.ts`")
  expect(comment).toContain(`\`src/f${MAX_LISTED - 1}.ts\`, and ${EXTRA} more.`)
  expect(comment).not.toContain(`src/f${MAX_LISTED}.ts`)
  const huge = partComment(ROOT, { ...TASK, notes: "n".repeat(MAX_READING_COMMENT_CHARACTERS) })
  expect(huge?.length).toBeLessThanOrEqual(MAX_READING_COMMENT_CHARACTERS)
})

test("an item with sub-items is told how many tasks it is, what every task keeps passing and what judges the work, and what happens next", () => {
  expect(readComment(ROOT, FINDINGS)).toBe(
    [
      "This item was read: it has 2 open sub-items, each of which is one task. What each needs before work starts was added to it as a comment.",
      [
        "Every task keeps this check passing, as it does on the base now: `bun run check`.",
        "The finished work is judged by: `bunx tsc --noEmit`, `bun test`.",
      ].join("\n"),
      `It is recorded as plan item-12 on branch ${BRANCH}. Work on it starts now.`,
    ].join("\n\n"),
  )
  expect(
    readComment(ROOT, {
      ...FINDINGS,
      checks: [],
      notes: "Run the formatter first.",
      automatic: false,
    }),
  ).toBe(
    [
      "This item was read: it has 2 open sub-items, each of which is one task. What each needs before work starts was added to it as a comment.",
      [
        "Every task keeps this check passing, as it does on the base now: `bun run check`.",
        "Notes on the whole item: Run the formatter first.",
      ].join("\n"),
      `It is recorded as plan item-12 on branch ${BRANCH}. Work on it starts once a person has approved it.`,
    ].join("\n\n"),
  )
})

test("an item without sub-items is one task, and its comment holds what that task needs as well", () => {
  const task: TaskReading = { ...TASK, key: "12", dependsOn: [], role: "developer", notes: "" }
  expect(readComment(ROOT, { ...FINDINGS, parts: 0, task, checks: [] })).toBe(
    [
      "This item was read: it is one task.",
      [
        "What it needs before work starts, as read from it and from the repository:",
        "- Files it changes: `src/add.ts`, `test/add.test.ts`.",
        "- Checks that prove it: `bun test test/add.test.ts`.",
      ].join("\n"),
      "Every task keeps this check passing, as it does on the base now: `bun run check`.",
      `It is recorded as plan item-12 on branch ${BRANCH}. Work on it starts now.`,
    ].join("\n\n"),
  )
})

test("an item's own comment posts the reader's notes in a role's form and the plan and branch as the host made them", () => {
  const comment = readComment(ROOT, {
    ...FINDINGS,
    notes: "Ask [~jdoe] about #7",
    plan: "fix-gh-12",
    branch: "plans/fix-gh-12",
  })
  expect(comment).toContain(
    `Notes on the whole item: Ask [${ZERO_WIDTH_SPACE}~jdoe] about #${ZERO_WIDTH_SPACE}7`,
  )
  expect(comment).toContain("plan fix-gh-12 on branch plans/fix-gh-12. ")
})

test("a taken item is told it is being read and where progress is posted", () => {
  expect(TAKEN_COMMENT).toBe(
    "This item is taken. It and its sub-items are being read, and what each needs before work starts is added to it as a comment. Progress is posted here.",
  )
})

test("an approved item is told its plan, its branch and when it is closed", () => {
  expect(approvedComment(BRANCH, PLANS)).toBe(
    `Work on this item starts now, as plan 0001-item-12 on branch ${BRANCH}. It is closed when the plan is complete.`,
  )
  expect(approvedComment(BRANCH, ["0001-a", "0002-b"])).toBe(
    `Work on this item starts now, as plans 0001-a, 0002-b on branch ${BRANCH}. It is closed when every plan is complete.`,
  )
})

test("a blocked item is told the cause and when it is read again", () => {
  expect(blockedComment("a reader found a sub-item cannot be worked as written")).toBe(
    `This item could not be started: a reader found a sub-item cannot be worked as written\n\n${RETAKEN_ON_CHANGE}`,
  )
  expect(RETAKEN_ON_CHANGE).toBe(
    "It is read again once its title, its description or one of its sub-items changes, or once it is asked for again.",
  )
})

test("a completed item is told its plans and how many sub-items were closed with it", () => {
  const plans = ["0001-add-a-flag", "0002-document-it"]
  expect(completionComment(plans, [])).toBe(
    "Every plan of this item is complete: 0001-add-a-flag, 0002-document-it.",
  )
  expect(completionComment(plans, ["12"])).toBe(
    "Every plan of this item is complete: 0001-add-a-flag, 0002-document-it. Its 1 sub-item was closed with it.",
  )
  expect(completionComment(plans, ["12", "13"])).toBe(
    "Every plan of this item is complete: 0001-add-a-flag, 0002-document-it. Its 2 sub-items were closed with it.",
  )
})

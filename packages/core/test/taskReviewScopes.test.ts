import { expect, test } from "bun:test"
import {
  aggregateScopeFindings,
  CROSS_CUTTING_SCOPE_ID,
  changedRows,
  classReports,
  MAX_REVIEW_SCOPES,
  MAX_SCOPE_CHANGED_LINES,
  scopeDescription,
  scopeMaterial,
  scopeReceipt,
  scopeReceiptInstructions,
  taskReviewScopes,
} from "../src/taskReviewScopes.ts"
import { DEFAULT_FINDING_SEVERITY, type Finding } from "../src/types.ts"

/** A unified diff with no context, as the host computes it for the scopes. */
function diffOf(files: { file: string; lines: string[] }[]): string {
  return files
    .map(({ file, lines }) =>
      [
        `diff --git a/${file} b/${file}`,
        `--- a/${file}`,
        `+++ b/${file}`,
        `@@ -0,0 +1,${lines.length} @@`,
        ...lines.map((line) => `+${line}`),
      ].join("\n"),
    )
    .join("\n")
}

test("the changed rows of a diff name their file and their new-file line", () => {
  const rows = changedRows(diffOf([{ file: "docs/a.md", lines: ["one", "two"] }]))
  expect(rows).toEqual([
    { file: "docs/a.md", line: 1, text: "one" },
    { file: "docs/a.md", line: 2, text: "two" },
  ])
})

test("the rows of a deleted file are rows of that file, with no new-file line", () => {
  const diff = [
    diffOf([{ file: "docs/a.md", lines: ["one"] }]),
    "diff --git a/docs/gone.md b/docs/gone.md",
    "deleted file mode 100644",
    "--- a/docs/gone.md",
    "+++ /dev/null",
    "@@ -1 +0,0 @@",
    "-old",
  ].join("\n")
  expect(changedRows(diff).at(-1)).toEqual({ file: "docs/gone.md", removedAt: 0, text: "old" })
})

test("a scope's reviewer reads its rows under each file's name, which is written once", () => {
  const diff = [
    diffOf([{ file: "docs/a.md", lines: ["one", "two"] }]),
    "diff --git a/docs/b.md b/docs/b.md",
    "--- a/docs/b.md",
    "+++ b/docs/b.md",
    "@@ -4 +4 @@",
    "-before",
    "+after",
  ].join("\n")
  const [scope] = taskReviewScopes(diff)
  expect(scopeMaterial(scope)).toBe(
    ["==> docs/a.md <==", "1: one", "2: two", "==> docs/b.md <==", "-: before", "4: after"].join(
      "\n",
    ),
  )
})

test("a change that fits one scope is one scope", () => {
  const scopes = taskReviewScopes(diffOf([{ file: "docs/a.md", lines: ["one", "two"] }]))
  expect(scopes).toHaveLength(1)
  expect(scopes[0].id).toBe("S1")
  expect(scopeDescription(scopes[0])).toBe("docs/a.md lines 1-2")
})

test("a small change in several files is one scope, not one per file", () => {
  const scopes = taskReviewScopes(
    diffOf([
      { file: "docs/a.md", lines: ["one"] },
      { file: "docs/b.md", lines: ["two"] },
    ]),
  )
  expect(scopes).toHaveLength(1)
  expect(scopeDescription(scopes[0])).toBe("docs/a.md lines 1-1, docs/b.md lines 1-1")
})

/** The changed lines a large change holds. */
const LARGE_CHANGE_LINES = MAX_SCOPE_CHANGED_LINES * 2 + MAX_SCOPE_CHANGED_LINES / 2

test("a large change is split into bounded scopes, each with its own range", () => {
  const lines = Array.from({ length: LARGE_CHANGE_LINES }, (_unused, index) => `line ${index + 1}`)
  const scopes = taskReviewScopes(diffOf([{ file: "docs/a.md", lines }]))
  expect(scopes.length).toBeGreaterThan(1)
  expect(scopes.map((scope) => scope.id)).toEqual(scopes.map((_scope, index) => `S${index + 1}`))
  for (const scope of scopes) {
    expect(scope.material.length).toBeLessThanOrEqual(MAX_SCOPE_CHANGED_LINES)
    expect(scopeDescription(scope)).toContain("docs/a.md")
  }
  // Every changed line is in exactly one scope.
  const rows = scopes.flatMap((scope) => scope.material.map((row) => row.line))
  expect(rows).toHaveLength(LARGE_CHANGE_LINES)
  expect(new Set(rows).size).toBe(LARGE_CHANGE_LINES)
})

test("the same class reported by two scopes is one class with both its notes", () => {
  const first: Finding = { title: "a citation that does not pin its claim", note: "site one" }
  const second: Finding = { title: "a citation that does not pin its claim", note: "site two" }
  const other: Finding = { title: "a bound stated tighter than the test", note: "site three" }
  const classes = aggregateScopeFindings([[first], [second, other]])
  expect(classes.map((entry) => entry.title)).toEqual([
    "a citation that does not pin its claim",
    "a bound stated tighter than the test",
  ])
  expect(classReports(classes[0]).map(({ note }) => note)).toEqual(["site one", "site two"])
})

test("a class two scopes rank differently keeps the higher severity, whichever scope reported first", () => {
  const ranked = (severity?: Finding["severity"]): Finding => ({
    title: "the error path is untested",
    ...(severity !== undefined && { severity }),
  })
  const severityOf = (first?: Finding["severity"], second?: Finding["severity"]) =>
    aggregateScopeFindings([[ranked(first)], [ranked(second)]])[0]?.severity ??
    DEFAULT_FINDING_SEVERITY
  expect(severityOf("minor", "blocker")).toBe("blocker")
  expect(severityOf("blocker", "minor")).toBe("blocker")
  expect(severityOf("major", "blocker")).toBe("blocker")
  // A report with no severity blocks as the default, which outranks a minor one.
  expect(severityOf("minor", undefined)).toBe(DEFAULT_FINDING_SEVERITY)
  expect(severityOf(undefined, "minor")).toBe(DEFAULT_FINDING_SEVERITY)
})

test("a scope's receipt names the scope it judged", () => {
  expect(scopeReceiptInstructions("S2")).toContain('"review_id": "S2"')
})

test("a range scope's receipt accepts only that scope's name", () => {
  const receipt = scopeReceipt({ id: "S2", ranges: [], material: [] }, ["S1", "S2"])
  expect(receipt.matches("S2")).toBe(true)
  // The same id in another spelling is the same scope.
  expect(receipt.matches(" s-2 ")).toBe(true)
  expect(receipt.matches("S1")).toBe(false)
  expect(receipt.matches(undefined)).toBe(false)
})

test("the cross-cutting scope's receipt accepts any name but a narrower range", () => {
  const receipt = scopeReceipt(
    { id: CROSS_CUTTING_SCOPE_ID, ranges: [], material: [], crossCutting: true },
    ["S1", "S2"],
  )
  // The reviewer held the whole change, so its verdict is the cross-cutting judgement.
  expect(receipt.matches(CROSS_CUTTING_SCOPE_ID)).toBe(true)
  expect(receipt.matches("spans-scopes")).toBe(true)
  expect(receipt.matches(undefined)).toBe(true)
  // A receipt naming a range says it judged that range instead.
  expect(receipt.matches("S1")).toBe(false)
})

/** The changed lines of a change past what the bounded scopes hold at their usual size. */
const HUGE_CHANGE_LINES = MAX_SCOPE_CHANGED_LINES * MAX_REVIEW_SCOPES * 2 + 1

test("a change past the scope count is split evenly into that many larger scopes, every line kept", () => {
  const lines = Array.from({ length: HUGE_CHANGE_LINES }, (_unused, index) => `row ${index + 1}`)
  const scopes = taskReviewScopes(diffOf([{ file: "docs/record.json", lines }]))
  expect(scopes).toHaveLength(MAX_REVIEW_SCOPES)
  expect(scopes.flatMap((scope) => scope.material.map((row) => row.line))).toEqual(
    lines.map((_line, index) => index + 1),
  )
})

test("a change the usual scopes hold within the count keeps their size", () => {
  const lines = Array.from(
    { length: MAX_SCOPE_CHANGED_LINES * MAX_REVIEW_SCOPES },
    (_unused, index) => `row ${index + 1}`,
  )
  const scopes = taskReviewScopes(diffOf([{ file: "docs/record.json", lines }]))
  expect(scopes).toHaveLength(MAX_REVIEW_SCOPES)
  expect(scopes.every((scope) => scope.material.length === MAX_SCOPE_CHANGED_LINES)).toBe(true)
})

/** The new-file line a modified block starts at, and the lines it replaces there. */
const BLOCK_START = 400
const BLOCK_LINES = 2

/** One modified block of `file` as Git writes it with no context: its removals, then its additions. */
function modifiedBlock(file: string, start: number, count: number): string {
  const lines = Array.from({ length: count }, (_unused, index) => `row ${start + index}`)
  return [
    `diff --git a/${file} b/${file}`,
    `--- a/${file}`,
    `+++ b/${file}`,
    `@@ -${start},${count} +${start},${count} @@`,
    ...lines.map((line) => `-old ${line}`),
    ...lines.map((line) => `+new ${line}`),
  ].join("\n")
}

test("a modified block's range starts at its first new line, though its removals are read first", () => {
  const [scope] = taskReviewScopes(modifiedBlock("src/big.ts", BLOCK_START, BLOCK_LINES))
  expect(scopeDescription(scope)).toBe(
    `src/big.ts lines ${BLOCK_START}-${BLOCK_START + BLOCK_LINES - 1}`,
  )
})

test("a large modified block is split into scopes whose ranges lie inside the block", () => {
  const scopes = taskReviewScopes(modifiedBlock("src/big.ts", BLOCK_START, MAX_SCOPE_CHANGED_LINES))
  expect(scopes).toHaveLength(2)
  for (const scope of scopes) {
    expect(scope.ranges).toHaveLength(1)
    expect(scope.ranges[0]?.start).toBeGreaterThanOrEqual(BLOCK_START)
    expect(scope.ranges[0]?.end).toBeLessThan(BLOCK_START + MAX_SCOPE_CHANGED_LINES)
  }
})

test("lines removed without a replacement are a range at the line they were removed from", () => {
  const diff = [
    "diff --git a/src/big.ts b/src/big.ts",
    "--- a/src/big.ts",
    "+++ b/src/big.ts",
    `@@ -${BLOCK_START + 1},${BLOCK_LINES} +${BLOCK_START},0 @@`,
    "-gone",
    "-gone too",
  ].join("\n")
  const [scope] = taskReviewScopes(diff)
  expect(scopeDescription(scope)).toBe(`src/big.ts lines ${BLOCK_START}-${BLOCK_START}`)
})

test("Git's note of a missing final newline is no changed row", () => {
  const diff = [
    "diff --git a/src/nonl.ts b/src/nonl.ts",
    "--- a/src/nonl.ts",
    "+++ b/src/nonl.ts",
    "@@ -3 +3 @@",
    "-c",
    "\\ No newline at end of file",
    "+C",
    "\\ No newline at end of file",
  ].join("\n")
  expect(changedRows(diff).map((row) => row.text)).toEqual(["c", "C"])
})

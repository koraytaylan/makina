import { expect, test } from "bun:test"
import {
  aggregateScopeFindings,
  changedRows,
  scopeDescription,
  scopeReceiptInstructions,
  taskReviewScopes,
} from "../src/taskReviewScopes.ts"
import type { Finding } from "../src/types.ts"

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
  expect(rows.map((row) => row.text)).toEqual(["docs/a.md:1: one", "docs/a.md:2: two"])
  expect(rows.map((row) => row.file)).toEqual(["docs/a.md", "docs/a.md"])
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
const LARGE_CHANGE_LINES = 150

test("a large change is split into bounded scopes, each with its own range", () => {
  const lines = Array.from({ length: LARGE_CHANGE_LINES }, (_unused, index) => `line ${index + 1}`)
  const scopes = taskReviewScopes(diffOf([{ file: "docs/a.md", lines }]))
  expect(scopes.length).toBeGreaterThan(1)
  expect(scopes.map((scope) => scope.id)).toEqual(scopes.map((_scope, index) => `S${index + 1}`))
  for (const scope of scopes) {
    expect(scope.material.length).toBeLessThanOrEqual(60)
    expect(scopeDescription(scope)).toContain("docs/a.md")
  }
  // Every changed line is in exactly one scope.
  const rows = scopes.flatMap((scope) => scope.material)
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
  expect(classes[0].note).toContain("site one")
  expect(classes[0].note).toContain("site two")
})

test("a scope's receipt names the scope it judged", () => {
  expect(scopeReceiptInstructions("S2")).toContain('"review_id": "S2"')
})

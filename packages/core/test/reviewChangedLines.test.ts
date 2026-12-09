import { describe, expect, test } from "bun:test"
import {
  atChangedCode,
  changedLinesOf,
  changesByScope,
  touchedScopes,
} from "../src/reviewChangedLines.ts"
import { settleLaterFindings } from "../src/taskReviewLedger.ts"
import { MAX_SCOPE_CHANGED_LINES, taskReviewScopes } from "../src/taskReviewScopes.ts"
import type { Finding } from "../src/types.ts"

const DIFF = `diff --git a/crates/vario_world/src/stencil.rs b/crates/vario_world/src/stencil.rs
--- a/crates/vario_world/src/stencil.rs
+++ b/crates/vario_world/src/stencil.rs
@@ -283,7 +283,8 @@ impl Sculpt {
 context
+added one
+added two
@@ -454,7 +460,0 @@ fn other() {
-removed only
diff --git a/tests/gone.rs b/tests/gone.rs
--- a/tests/gone.rs
+++ /dev/null
@@ -1,2 +0,0 @@
-old
-older
`

function defect(title: string, file?: string, extra: Partial<Finding> = {}): Finding {
  return { title, severity: "major", ...(file !== undefined && { file }), ...extra }
}

const FIRST_HUNK_START = 283
/** A line above the first hunk, which no change touches. */
const ABOVE_FIRST_HUNK = 280
const FIRST_HUNK_END = 290
const DELETION_LINE = 460

describe("the lines a task changed since its rejected snapshot", () => {
  test("hunks give the new-side line ranges of each changed file", () => {
    const lines = changedLinesOf(DIFF)
    expect(lines.get("crates/vario_world/src/stencil.rs")).toEqual([
      [FIRST_HUNK_START, FIRST_HUNK_END],
      [DELETION_LINE, DELETION_LINE + 1],
    ])
  })

  test("a deleted file counts as changed at its old name, every line of it", () => {
    expect(changedLinesOf(DIFF).get("tests/gone.rs")).toEqual([[0, Number.MAX_SAFE_INTEGER]])
  })

  test("a removed line that begins like a file name leaves the hunks after it with their file", () => {
    const diff = [
      "diff --git a/db/schema.sql b/db/schema.sql",
      "--- a/db/schema.sql",
      "+++ b/db/schema.sql",
      "@@ -3 +3,0 @@",
      "--- a comment the change removed",
      `@@ -${DELETION_LINE} +${DELETION_LINE} @@`,
      "+changed",
    ].join("\n")
    expect([...changedLinesOf(diff).keys()]).toEqual(["db/schema.sql"])
    expect(atChangedCode(defect("g", `db/schema.sql:${DELETION_LINE}`), changedLinesOf(diff))).toBe(
      true,
    )
  })

  test("a finding at a changed line is at changed code; at an untouched line it is not", () => {
    const lines = changedLinesOf(DIFF)
    expect(atChangedCode(defect("a", "crates/vario_world/src/stencil.rs:285"), lines)).toBe(true)
    expect(atChangedCode(defect("b", "crates/vario_world/src/stencil.rs:12"), lines)).toBe(false)
  })

  test("a path given without its crate prefix still matches by its tail", () => {
    const lines = changedLinesOf(DIFF)
    expect(atChangedCode(defect("c", "src/stencil.rs:286"), lines)).toBe(true)
  })

  test("a finding in an unchanged file is not at changed code", () => {
    expect(atChangedCode(defect("d", "src/other.rs:286"), changedLinesOf(DIFF))).toBe(false)
  })

  test("a location that cannot be read, or a file without a line, stands", () => {
    const lines = changedLinesOf(DIFF)
    expect(atChangedCode(defect("e"), lines)).toBe(true)
    expect(atChangedCode(defect("f", "crates/vario_world/src/stencil.rs"), lines)).toBe(true)
  })
})

describe("a finding's cited lines against the changes whose file can and cannot be named", () => {
  test("a finding cited as a line range or as line:column is at changed code when any of its lines is", () => {
    const lines = changedLinesOf(DIFF)
    const at = (locator: string) => atChangedCode(defect("r", `${STENCIL}:${locator}`), lines)
    expect(at("284-286")).toBe(true)
    expect(at("285:4")).toBe(true)
    // A range that starts above the hunk and ends inside it holds a changed line.
    expect(at(`${ABOVE_FIRST_HUNK}-${FIRST_HUNK_START}`)).toBe(true)
    expect(at("10-12")).toBe(false)
    expect(at("12:4")).toBe(false)
  })

  test("a changed file whose name cannot be read keeps a finding in a file no named change matches", () => {
    const unreadable = String.raw`"b/src/\q.rs"`
    const unnamed = [
      `diff --git "a/src/q.rs" ${unreadable}`,
      `--- ${unreadable}`,
      `+++ ${unreadable}`,
      "@@ -1 +1 @@",
      "-old",
      "+new",
    ].join("\n")
    const lines = changedLinesOf(`${DIFF}${unnamed}`)
    expect(atChangedCode(defect("d", "src/other.rs:286"), lines)).toBe(true)
    // A finding in a file a named change matches is still judged by its lines.
    expect(atChangedCode(defect("b", `${STENCIL}:12`), lines)).toBe(false)
  })
})

describe("the findings a later round may block the task with", () => {
  const ledger = [defect("open class", "src/a.rs:10")]

  test("with no measured change set, every finding stands", () => {
    const { kept, dropped } = settleLaterFindings([defect("x", "src/b.rs:1")], ledger, undefined)
    expect(kept.map((finding) => finding.title)).toEqual(["x"])
    expect(dropped).toEqual([])
  })

  test("a finding on untouched code is dropped, so a later round cannot reject on a fresh sample", () => {
    const changed = changedLinesOf(DIFF)
    const { kept, dropped } = settleLaterFindings(
      [defect("fresh sample", "src/other.rs:99"), defect("changed", "src/stencil.rs:285")],
      [],
      changed,
    )
    expect(kept.map((finding) => finding.title)).toEqual(["changed"])
    expect(dropped.map((finding) => finding.title)).toEqual(["fresh sample"])
  })

  test("a finding at changed code is kept however its locator names the line", () => {
    const { kept, dropped } = settleLaterFindings(
      [
        defect("a range", "src/stencil.rs:284-286"),
        defect("a column", "src/stencil.rs:285:4"),
        defect("a range of untouched lines", "src/stencil.rs:10-12"),
      ],
      [],
      changedLinesOf(DIFF),
    )
    expect(kept.map((finding) => finding.title)).toEqual(["a range", "a column"])
    expect(dropped.map((finding) => finding.title)).toEqual(["a range of untouched lines"])
  })

  test("an open ledger class is judged whether it is restated by id or by title", () => {
    const changed = changedLinesOf(DIFF)
    const { kept, dropped } = settleLaterFindings(
      [
        defect("reworded", "src/a.rs:10", { restates: "L1" }),
        defect("open class", "src/a.rs:10"),
        defect("unrelated", "src/a.rs:10"),
      ],
      ledger,
      changed,
    )
    expect(kept.map((finding) => finding.title)).toEqual(["reworded", "open class"])
    expect(dropped.map((finding) => finding.title)).toEqual(["unrelated"])
  })
})

const STENCIL = "crates/vario_world/src/stencil.rs"
const SCOPE_TOUCHED_START = 280
const SCOPE_TOUCHED_END = 300
const SCOPE_UNTOUCHED_END = 50
const SCOPE_ELSEWHERE_END = 500
const CITED_LINE = 40
/** The header of the file the modified-block scopes change, and the new-file lines its two blocks start at. */
const FILE_HEADER = ["diff --git a/src/big.ts b/src/big.ts", "--- a/src/big.ts", "+++ b/src/big.ts"]
const FIRST_BLOCK = 1000
const SECOND_BLOCK = 2000

describe("the scopes a later round judges", () => {
  const changed = changedLinesOf(DIFF)
  const scope = (id: string, file: string, start: number, end: number) => ({
    id,
    ranges: [{ file, start, end }],
  })

  test("a scope holding a changed line is judged; an untouched scope is not", () => {
    const scopes = [
      scope("touched", "crates/vario_world/src/stencil.rs", SCOPE_TOUCHED_START, SCOPE_TOUCHED_END),
      scope("untouched", "crates/vario_world/src/stencil.rs", 1, SCOPE_UNTOUCHED_END),
      scope("elsewhere", "src/other.rs", 1, SCOPE_ELSEWHERE_END),
    ]
    expect(touchedScopes(scopes, changed, []).map((item) => item.id)).toEqual(["touched"])
  })

  test("a change above the modified blocks two scopes hold touches neither", () => {
    // Git writes a modified block as its removals, then its additions, so each scope starts with removed rows.
    const rows = Array.from({ length: MAX_SCOPE_CHANGED_LINES / 2 }, (_unused, index) => index)
    const block = (start: number) => [
      `@@ -${start},${rows.length} +${start},${rows.length} @@`,
      ...rows.map((row) => `-old ${row}`),
      ...rows.map((row) => `+new ${row}`),
    ]
    const scopes = taskReviewScopes(
      [...FILE_HEADER, ...block(FIRST_BLOCK), ...block(SECOND_BLOCK)].join("\n"),
    )
    expect(scopes.map((judged) => judged.id)).toEqual(["S1", "S2"])
    const changeAt = (line: number) =>
      changedLinesOf([...FILE_HEADER, `@@ -${line} +${line} @@`, "-before", "+after"].join("\n"))
    expect(touchedScopes(scopes, changeAt(1), [])).toEqual([])
    expect(touchedScopes(scopes, changeAt(SECOND_BLOCK), []).map((judged) => judged.id)).toEqual([
      "S2",
    ])
  })

  test("a scope an open ledger class cites is judged even when its lines did not change", () => {
    const scopes = [scope("cited", "src/other.rs", 1, SCOPE_ELSEWHERE_END)]
    const ledger = [{ title: "open", file: `src/other.rs:${CITED_LINE}` }]
    expect(touchedScopes(scopes, changed, ledger).map((item) => item.id)).toEqual(["cited"])
  })
})

describe("the changes each scope's reviewer is shown", () => {
  const scope = (file: string, start: number, end: number) => ({ ranges: [{ file, start, end }] })
  const first = scope(STENCIL, SCOPE_TOUCHED_START, SCOPE_TOUCHED_END)
  const second = scope(STENCIL, SCOPE_TOUCHED_END + 1, SCOPE_ELSEWHERE_END)
  const elsewhere = scope("src/other.rs", 1, SCOPE_ELSEWHERE_END)

  test("a scope is shown the hunks that touch its ranges, under their file's header", () => {
    const [one, two] = changesByScope(DIFF, [first, second, elsewhere])
    expect(one).toContain(`+++ b/${STENCIL}\n@@ -283,7 +283,8 @@`)
    expect(one).toContain("+added one")
    expect(one).not.toContain("-removed only")
    expect(two).toContain(`+++ b/${STENCIL}\n@@ -454,7 +460,0 @@`)
    expect(two).not.toContain("+added one")
  })

  test("a hunk that touches no scope of the round is shown to every scope, so no change goes unread", () => {
    const parts = changesByScope(DIFF, [first, second, elsewhere])
    for (const part of parts) {
      expect(part).toContain("--- a/tests/gone.rs\n+++ /dev/null\n@@ -1,2 +0,0 @@\n-old\n-older")
    }
  })

  test("a file with no hunks is shown to every scope", () => {
    const binary = "diff --git a/art.png b/art.png\nBinary files a/art.png and b/art.png differ"
    const parts = changesByScope(`${DIFF}${binary}`, [first, elsewhere])
    expect(parts.every((part) => part.includes(binary))).toBe(true)
  })

  test("a scope no change touches is shown nothing when every hunk has a scope", () => {
    const whole = scope(STENCIL, 1, SCOPE_ELSEWHERE_END)
    const gone = scope("tests/gone.rs", 0, 0)
    expect(changesByScope(DIFF, [whole, gone, elsewhere])[2]).toBe("")
  })
})

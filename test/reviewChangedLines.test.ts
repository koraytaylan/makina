import { describe, expect, test } from "bun:test"
import { atChangedCode, changedLinesOf, touchedScopes } from "../src/reviewChangedLines.ts"
import { settleLaterFindings } from "../src/taskReviewLedger.ts"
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

const SCOPE_TOUCHED_START = 280
const SCOPE_TOUCHED_END = 300
const SCOPE_UNTOUCHED_END = 50
const SCOPE_ELSEWHERE_END = 500
const CITED_LINE = 40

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

  test("a scope an open ledger class cites is judged even when its lines did not change", () => {
    const scopes = [scope("cited", "src/other.rs", 1, SCOPE_ELSEWHERE_END)]
    const ledger = [{ title: "open", file: `src/other.rs:${CITED_LINE}` }]
    expect(touchedScopes(scopes, changed, ledger).map((item) => item.id)).toEqual(["cited"])
  })
})

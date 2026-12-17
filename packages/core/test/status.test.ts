import { describe, expect, test } from "bun:test"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"
import { statusRecordPreserved } from "../src/planRecordRepair.ts"
import { factoryRunsSections, recordPlanRun } from "../src/status.ts"
import { completedSummary } from "../src/statusCompletion.ts"
import { recordRollupRow } from "../src/statusRollup.ts"
import { scratchDirectories } from "./execution.ts"

/** The runs section after a second entry joins the approved first one. */
const RUNS_AFTER_SECOND = /^\n\n- 2026-01-01 00:00:00Z — first\n- \S+ \S+ — second\n\n$/u

/** A runs section created at the end of a document with one stamped entry. */
const NEW_RUNS_SECTION = /^\n## Factory runs\n\n- \S+ \S+ — completed\n$/u

const scratch = scratchDirectories("makina-status-test-")

describe("plan STATUS.md run records", () => {
  test("abbreviates home paths without changing sibling or unrelated paths", async () => {
    const planDir = await scratch()
    const home = homedir()
    const line = `checkout ${home}/repo; log ${home}/.cache/run.log; sibling ${home}-other/repo; relative docs/plans; external /opt/repo; existing ~/repo`
    await recordPlanRun(planDir, line)
    const text = await readFile(join(planDir, "STATUS.md"), "utf8")
    expect(text).toContain(
      `checkout ~/repo; log ~/.cache/run.log; sibling ${home}-other/repo; relative docs/plans; external /opt/repo; existing ~/repo`,
    )
    expect(text).not.toContain(`${home}/`)
  })

  test("appends a Factory runs section", async () => {
    const planDir = await scratch()
    await writeFile(join(planDir, "STATUS.md"), "# Plan 0001 — status\n")
    await recordPlanRun(planDir, "completed 2/2")
    const text = await readFile(join(planDir, "STATUS.md"), "utf8")
    expect(text).toContain("## Factory runs")
    expect(text).toContain("- ")
    expect(text).toContain("completed 2/2")
    await recordPlanRun(planDir, "rerun completed")
    const text2 = await readFile(join(planDir, "STATUS.md"), "utf8")
    expect(text2).toContain("rerun completed")
    expect(text2.match(/## Factory runs/gu)).toHaveLength(1)
  })
})

describe("Factory runs section placement", () => {
  test("appends each entry to the end of the runs section, before later sections", async () => {
    const planDir = await scratch()
    const original =
      "# Status\n\n## Factory runs\n\n- 2026-01-01 00:00:00Z — first\n\n## Notes\n\nApproved prose.\n"
    await writeFile(join(planDir, "STATUS.md"), original)
    await recordPlanRun(planDir, "second")
    const text = await readFile(join(planDir, "STATUS.md"), "utf8")
    const sections = factoryRunsSections(text)
    expect(sections.runs).toMatch(RUNS_AFTER_SECOND)
    expect(sections.after).toBe("## Notes\n\nApproved prose.\n")
    expect(`${sections.before}${sections.heading}${sections.runs}${sections.after}`).toBe(text)
  })

  test("only a whole-line level-two heading opens the section", async () => {
    const planDir = await scratch()
    const original =
      "# Status\n\nThe factory writes a ## Factory runs log.\n\n### Factory runs\n\nAuthor note.\n"
    await writeFile(join(planDir, "STATUS.md"), original)
    await recordPlanRun(planDir, "completed")
    const text = await readFile(join(planDir, "STATUS.md"), "utf8")
    expect(text.startsWith(original)).toBe(true)
    expect(text.slice(original.length)).toMatch(NEW_RUNS_SECTION)
    expect(factoryRunsSections(original)).toEqual({ before: original, runs: "", after: "" })
  })
})

describe("roll-up board row update", () => {
  test("updates the matching plan row", async () => {
    const root = await scratch()
    const plansDir = join(root, "docs", "plans")
    await mkdir(plansDir, { recursive: true })
    await writeFile(
      join(plansDir, "STATUS.md"),
      "# Plans — roll-up board\n\n| Plan | Title | Status | Tasks | Outcome | Status doc |\n|---|---|---|---|---|---|\n| 0001 | Add math | 📋 Planned | 0/2 | outcome | [status](0001-add-math/STATUS.md) |\n",
    )
    await recordRollupRow(root, "0001-add-math", "✅ Complete", "2/2")
    const text = await readFile(join(plansDir, "STATUS.md"), "utf8")
    expect(text).toContain("✅ Complete")
    expect(text).toContain("| 2/2 |")
    expect(text).not.toContain("📋 Planned")
  })

  test("creates a missing board and appends a missing row", async () => {
    const root = await scratch()
    await recordRollupRow(root, "0001-add-math", "✅ Complete", "2/2")
    expect(await readFile(join(root, "docs/plans/STATUS.md"), "utf8")).toContain("| 0001 |")
    const plansDir = join(root, "docs", "plans")
    await mkdir(plansDir, { recursive: true })
    await writeFile(
      join(plansDir, "STATUS.md"),
      "# board\n\n| 0002 | other | 📋 Planned | 0/1 | x | y |\n",
    )
    // A board without a row for this plan gains one, so the two records align.
    await recordRollupRow(root, "0001-add-math", "✅ Complete", "2/2")
    const text = await readFile(join(plansDir, "STATUS.md"), "utf8")
    expect(text).toContain("| 0001 | 0001-add-math | ✅ Complete | 2/2 |")
  })
})

describe("roll-up board row formatting", () => {
  test("rewrites the row exactly, with no trailing space and its CRLF ending kept", async () => {
    const root = await scratch()
    const plansDir = join(root, "docs", "plans")
    await mkdir(plansDir, { recursive: true })
    const header =
      "| Plan | Title | Status | Tasks | Outcome | Status doc |\r\n|---|---|---|---|---|---|\r\n"
    await writeFile(
      join(plansDir, "STATUS.md"),
      `# board\r\n\r\n${header}| 0001 | Add math | 📋 Planned | 0/2 | outcome | [status](0001-add-math/STATUS.md) |\r\n`,
    )
    await recordRollupRow(root, "0001-add-math", "✅ Complete", "2/2")
    expect(await readFile(join(plansDir, "STATUS.md"), "utf8")).toBe(
      `# board\r\n\r\n${header}| 0001 | Add math | ✅ Complete | 2/2 | outcome | [status](0001-add-math/STATUS.md) |\r\n`,
    )
  })

  test("a row without a closing pipe keeps every cell and gains one", async () => {
    const root = await scratch()
    const plansDir = join(root, "docs", "plans")
    await mkdir(plansDir, { recursive: true })
    await writeFile(
      join(plansDir, "STATUS.md"),
      "# board\n\n| 0001 | Add math | 📋 Planned | 0/2 | outcome | [status](0001-add-math/STATUS.md)\n",
    )
    await recordRollupRow(root, "0001-add-math", "✅ Complete", "2/2")
    expect(await readFile(join(plansDir, "STATUS.md"), "utf8")).toBe(
      "# board\n\n| 0001 | Add math | ✅ Complete | 2/2 | outcome | [status](0001-add-math/STATUS.md) |\n",
    )
  })
})

const RECORD = [
  "---",
  "status: in_progress",
  "---",
  "# Plan 0012 — Stall — Spin — 🔄 In progress",
  "",
  "- **Status:** 🔄 In progress.",
  "- **Goal:** Stall — and spin.",
  "- **Progress:** 16/23 tasks done.",
  "- **Integration:** `planned`.",
  "",
  "## Factory runs",
  "",
  "- 2026-01-01 00:00:00Z — **Status:** kept",
  "",
].join("\n")

describe("a completed plan's STATUS.md summary", () => {
  const facts = { landed: 23, skipped: 0, gates: [{ name: "check", command: "git diff --check" }] }

  test("states completion and keeps the title, the goal and the run history", () => {
    const text = completedSummary(RECORD, facts)
    expect(text).toContain("# Plan 0012 — Stall — Spin — ✅ Complete\n")
    expect(text).toContain("- **Status:** ✅ Complete.\n")
    expect(text).toContain("- **Goal:** Stall — and spin.\n")
    expect(text).toContain("- **Progress:** 23/23 tasks done.\n")
    expect(text).toContain("- **Integration:** final plan gates passed on the combined tree.\n")
    expect(text).toContain("- 2026-01-01 00:00:00Z — **Status:** kept\n")
    expect(text).not.toContain("In progress")
  })

  test("records task-only verification when the combined tree had no gate", () => {
    expect(completedSummary(RECORD, { ...facts, gates: [] })).toContain(
      "- **Integration:** task-only verification (no combined-tree gate ran).",
    )
  })

  test("names skipped gated tasks, and leaves a record without these lines as it was", () => {
    expect(completedSummary(RECORD, { ...facts, skipped: 2 })).toContain(
      "23/23 tasks done; 2 gated skipped.",
    )
    expect(completedSummary("# Plan\n", facts)).toBe("# Plan\n")
  })

  test("keeps a CRLF record's line endings", () => {
    const text = completedSummary(RECORD.replaceAll("\n", "\r\n"), facts)
    expect(text.replaceAll("\r\n", "")).not.toContain("\n")
  })

  test("still counts as the approved record, unlike any other edit of it", () => {
    expect(statusRecordPreserved(RECORD, completedSummary(RECORD, facts))).toBe(true)
    expect(statusRecordPreserved(RECORD, RECORD.replace("and spin", "only"))).toBe(false)
  })
})

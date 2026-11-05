import { describe, expect, test } from "bun:test"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { PLAN_ROLLUP_RECORD } from "../src/planPaths.ts"
import {
  readPlanStatusMarker,
  readPlanStatusRecord,
  recordPlanRun,
  writeStatusMarker,
} from "../src/status.ts"
import { assessPlanCompletion } from "../src/statusDependencies.ts"
import { ROLLUP_COMPLETE, recordRollupRow } from "../src/statusRollup.ts"
import { scratchDirectories } from "./execution.ts"
import { BOARD_HEADER, board, publishPlan } from "./statusHarness.ts"

/** A CRLF runs section with a stamped entry appended before the following section. */
const CRLF_RUN_BEFORE_SECTION =
  /^# Status\r\n\r\n## Factory runs\r\n\r\n- old\r\n- \S+ \S+ — new\r\n\r\n## Notes\r\n$/u

/** A stamped CRLF entry filling a runs section that was empty before the following section. */
const CRLF_RUN_INTO_EMPTY_SECTION =
  /^# S\r\n\r\n## Factory runs\r\n- \S+ \S+ — run\r\n\r\n## Notes\r\nx\r\n$/u

/** A carriage return or line feed outside a complete CRLF pair. */
const LONE_LINE_BREAK_CHARACTER = /[\r\n]/u

/** A CRLF runs section created at the end of a document ending in a blank line. */
const CRLF_NEW_RUNS_SECTION = /^# Status\r\n\r\n## Factory runs\r\n\r\n- \S+ \S+ — first\r\n$/u

const scratch = scratchDirectories("makina-status-test-")

/** A board whose table is followed by a legend section. */
const LEGEND = "\n## Legend\n\nNotes here.\n"

const NEW_ROW = "| 0001 | 0001-a | ✅ Complete | 1/1 | — | [status](0001-a/STATUS.md) |"

const OTHER_ROW = "| 0002 | B | 📋 Planned | 0/1 | x | [status](0002-b/STATUS.md) |"

/** Write the roll-up board text exactly, then add the 0001-a row and return the result. */
async function boardAfterAppend(text: string): Promise<string> {
  const root = await scratch()
  const path = join(root, "docs", "plans", "STATUS.md")
  await mkdir(join(root, "docs", "plans"), { recursive: true })
  await writeFile(path, text)
  await recordRollupRow(root, "0001-a", "✅ Complete", "1/1")
  return readFile(path, "utf8")
}

describe("a missing roll-up row is added inside the table", () => {
  test("an empty table followed by a section gains the row under its delimiter", async () => {
    expect(await boardAfterAppend(`# Plans\n\n${BOARD_HEADER}${LEGEND}`)).toBe(
      `# Plans\n\n${BOARD_HEADER}${NEW_ROW}\n${LEGEND}`,
    )
  })

  test("a table with rows gains the row after its last row, the section unchanged", async () => {
    expect(await boardAfterAppend(`# Plans\n\n${BOARD_HEADER}${OTHER_ROW}\n${LEGEND}`)).toBe(
      `# Plans\n\n${BOARD_HEADER}${OTHER_ROW}\n${NEW_ROW}\n${LEGEND}`,
    )
  })

  test("a table ending the file without a line break is terminated before the row", async () => {
    expect(await boardAfterAppend(`# Plans\n\n${BOARD_HEADER}${OTHER_ROW}`)).toBe(
      `# Plans\n\n${BOARD_HEADER}${OTHER_ROW}\n${NEW_ROW}\n`,
    )
  })
})

/** Convert LF text to CRLF. */
const crlf = (text: string) => text.replaceAll("\n", "\r\n")

describe("status writers keep a CRLF record's line endings", () => {
  test("a row added to a CRLF board, including one ending in a blank line, is CRLF", async () => {
    const tableBoard = `# Plans\n\n${BOARD_HEADER}${OTHER_ROW}\n`
    expect(await boardAfterAppend(crlf(`${tableBoard}\n`))).toBe(
      crlf(`${tableBoard}${NEW_ROW}\n\n`),
    )
    expect(await boardAfterAppend(crlf(`${tableBoard}${LEGEND}`))).toBe(
      crlf(`${tableBoard}${NEW_ROW}\n${LEGEND}`),
    )
    // Without a table header the row starts a new CRLF table after a blank line.
    expect(await boardAfterAppend(crlf(`# board\n\n${OTHER_ROW}\n\n`))).toBe(
      crlf(`# board\n\n${OTHER_ROW}\n\n${BOARD_HEADER}${NEW_ROW}\n`),
    )
  })

  test("recordPlanRun appends a CRLF entry before a following section", async () => {
    const planDir = await scratch()
    const path = join(planDir, "STATUS.md")
    await writeFile(path, crlf("# Status\n\n## Factory runs\n\n- old\n\n## Notes\n"))
    await recordPlanRun(planDir, "new")
    const text = await readFile(path, "utf8")
    expect(text.replaceAll("\r\n", "")).not.toContain("\n")
    expect(text).toMatch(CRLF_RUN_BEFORE_SECTION)
    await writeFile(path, crlf("# Status\n\n"))
    await recordPlanRun(planDir, "first")
    expect(await readFile(path, "utf8")).toMatch(CRLF_NEW_RUNS_SECTION)
  })

  test("recordPlanRun fills an empty CRLF runs section without doubling its carriage return", async () => {
    const planDir = await scratch()
    const path = join(planDir, "STATUS.md")
    await writeFile(path, "# S\r\n\r\n## Factory runs\r\n## Notes\r\nx\r\n")
    await recordPlanRun(planDir, "run")
    const text = await readFile(path, "utf8")
    expect(text).not.toContain("\r\r\n")
    expect(text.replaceAll("\r\n", "")).not.toMatch(LONE_LINE_BREAK_CHARACTER)
    expect(text).toMatch(CRLF_RUN_INTO_EMPTY_SECTION)
  })

  test("writeStatusMarker adds a CRLF header to a CRLF document", async () => {
    const root = await scratch()
    const path = join(root, "task.md")
    await writeFile(path, "# Task\r\nbody\r\n")
    await writeStatusMarker(path, "done")
    expect(await readFile(path, "utf8")).toBe("---\r\nstatus: done\r\n---\r\n# Task\r\nbody\r\n")
  })
})

describe("a roll-up row written without a leading pipe", () => {
  const pipelessRow = "0001 | Add | 📋 Planned | 0/2 | out | [status](0001-add/STATUS.md)"

  test("is located, rewritten with its plan number and Outcome kept, and read by its Status cell", async () => {
    const root = await scratch()
    await publishPlan(root, "0001-add", "---\nstatus: completed\n---\n")
    await board(root, pipelessRow)
    expect(await assessPlanCompletion(root, "0001-add")).toMatchObject({
      own: "completed",
      rollup: "todo",
      completed: false,
    })
    await recordRollupRow(root, "0001-add", ROLLUP_COMPLETE, "2/2")
    expect(await readFile(join(root, "docs/plans/STATUS.md"), "utf8")).toBe(
      `# Plans — roll-up board\n\n${BOARD_HEADER}| 0001 | Add | ✅ Complete | 2/2 | out | [status](0001-add/STATUS.md) |\n`,
    )
    expect(await assessPlanCompletion(root, "0001-add")).toMatchObject({
      rollup: "completed",
      completed: true,
    })
  })
})

describe("an unreadable or malformed completion record is named as such", () => {
  test("a STATUS.md that is a directory is unreadable, not missing", async () => {
    const root = await scratch()
    await mkdir(join(root, "docs/plans/0001-a/STATUS.md"), { recursive: true })
    await board(root, "| 0001 | A | ✅ Complete | 1/1 | ok | [status](0001-a/STATUS.md) |")
    expect(await readPlanStatusRecord(join(root, "docs/plans/0001-a"))).toEqual({
      kind: "unreadable",
      code: "EISDIR",
    })
    expect(await readPlanStatusMarker(join(root, "docs/plans/0001-a"))).toBeUndefined()
    expect(await assessPlanCompletion(root, "0001-a")).toMatchObject({
      completed: false,
      detail: "0001-a/STATUS.md is unreadable (EISDIR)",
    })
  })

  test("a roll-up board that is a directory is unreadable, not missing", async () => {
    const root = await scratch()
    await publishPlan(root, "0001-a", "---\nstatus: completed\n---\n")
    await mkdir(join(root, "docs/plans/STATUS.md"), { recursive: true })
    expect(await assessPlanCompletion(root, "0001-a")).toMatchObject({
      own: "completed",
      completed: false,
      detail: `${PLAN_ROLLUP_RECORD} is unreadable (EISDIR)`,
    })
  })

  test("a STATUS.md whose frontmatter is not valid YAML is named, not reported statusless", async () => {
    const root = await scratch()
    await publishPlan(root, "0001-a", "---\nstatus: [completed\n---\n")
    await board(root, "| 0001 | A | ✅ Complete | 1/1 | ok | [status](0001-a/STATUS.md) |")
    expect(await readPlanStatusRecord(join(root, "docs/plans/0001-a"))).toEqual({
      kind: "unrecognized",
      invalid: expect.stringContaining("frontmatter is not valid YAML: "),
    })
    expect(await assessPlanCompletion(root, "0001-a")).toMatchObject({
      completed: false,
      detail: expect.stringContaining("0001-a/STATUS.md frontmatter is not valid YAML: "),
    })
  })

  test.each([
    ["an empty", "---\n---\n"],
    ["a comment-only", "---\n# note\n---\n"],
  ])("%s frontmatter block is named as not a mapping, like the plan loader", async (_, text) => {
    const root = await scratch()
    await publishPlan(root, "0001-a", text)
    await board(root, "| 0001 | A | ✅ Complete | 1/1 | ok | [status](0001-a/STATUS.md) |")
    expect(await readPlanStatusRecord(join(root, "docs/plans/0001-a"))).toEqual({
      kind: "unrecognized",
      invalid: "frontmatter must be a mapping",
    })
    expect(await assessPlanCompletion(root, "0001-a")).toMatchObject({
      completed: false,
      detail: "0001-a/STATUS.md frontmatter must be a mapping",
    })
  })
})

describe("a board without a roll-up table gains one", () => {
  const secondRow = "| 0002 | 0002-b | ✅ Complete | 1/1 | — | [status](0002-b/STATUS.md) |"

  test("the first row starts a table after a blank line, and the next row joins it", async () => {
    const root = await scratch()
    const path = join(root, "docs", "plans", "STATUS.md")
    await mkdir(join(root, "docs", "plans"), { recursive: true })
    await writeFile(path, "# Plans\n\nNo plans yet.\n")
    await recordRollupRow(root, "0001-a", ROLLUP_COMPLETE, "1/1")
    await recordRollupRow(root, "0002-b", ROLLUP_COMPLETE, "1/1")
    expect(await readFile(path, "utf8")).toBe(
      `# Plans\n\nNo plans yet.\n\n${BOARD_HEADER}${NEW_ROW}\n${secondRow}\n`,
    )
  })

  test("a CRLF board gains a CRLF table, and an empty board a bare table", async () => {
    expect(await boardAfterAppend(crlf("# Plans\n\nNo plans yet.\n\n\n"))).toBe(
      crlf(`# Plans\n\nNo plans yet.\n\n${BOARD_HEADER}${NEW_ROW}\n`),
    )
    expect(await boardAfterAppend("")).toBe(`${BOARD_HEADER}${NEW_ROW}\n`)
  })
})

describe("roll-up table detection counts only inner cells", () => {
  const narrowTable =
    "| Icon | Meaning | Since | Owner |\n|---|---|---|---|\n| ✅ | done | v1 | host |\n"

  test("a four-column legend above the roll-up table neither receives nor supplies rows", async () => {
    const root = await scratch()
    const path = join(root, "docs", "plans", "STATUS.md")
    await mkdir(join(root, "docs", "plans"), { recursive: true })
    const legend = `${narrowTable}| 0003 | x | ✅ Complete | y |\n`
    await writeFile(path, `# Plans\n\n${legend}\n${BOARD_HEADER}${OTHER_ROW}\n`)
    await publishPlan(root, "0003-c", "---\nstatus: completed\n---\n")
    // The narrow row numbered 0003 is not a roll-up row, so the plan has none yet.
    expect(await assessPlanCompletion(root, "0003-c")).toMatchObject({ completed: false })
    await recordRollupRow(root, "0003-c", ROLLUP_COMPLETE, "1/1")
    expect(await readFile(path, "utf8")).toBe(
      `# Plans\n\n${legend}\n${BOARD_HEADER}${OTHER_ROW}\n| 0003 | 0003-c | ✅ Complete | 1/1 | — | [status](0003-c/STATUS.md) |\n`,
    )
    expect(await assessPlanCompletion(root, "0003-c")).toMatchObject({ completed: true })
  })
})

describe("an escaped pipe stays inside its roll-up cell", () => {
  const escapedRow = "| 0004 | A \\| B | todo | 0/1 | — | [status](0004-d/STATUS.md) |"

  test("the row is rewritten with its title intact and read by its Status cell", async () => {
    const root = await scratch()
    await publishPlan(root, "0004-d", "---\nstatus: completed\n---\n")
    await board(root, escapedRow)
    expect(await assessPlanCompletion(root, "0004-d")).toMatchObject({
      rollup: "todo",
      completed: false,
    })
    await recordRollupRow(root, "0004-d", ROLLUP_COMPLETE, "1/1")
    expect(await readFile(join(root, "docs/plans/STATUS.md"), "utf8")).toBe(
      `# Plans — roll-up board\n\n${BOARD_HEADER}| 0004 | A \\| B | ✅ Complete | 1/1 | — | [status](0004-d/STATUS.md) |\n`,
    )
    expect(await assessPlanCompletion(root, "0004-d")).toMatchObject({
      rollup: "completed",
      completed: true,
    })
  })

  test("a pipe after an escaped backslash still separates cells", async () => {
    const root = await scratch()
    await publishPlan(root, "0004-d", "---\nstatus: completed\n---\n")
    // `A \\` ends in an escaped backslash, so the following pipe closes the Title cell.
    await board(root, "| 0004 | A \\\\| ✅ Complete | 1/1 | — | [status](0004-d/STATUS.md) |")
    expect(await assessPlanCompletion(root, "0004-d")).toMatchObject({
      rollup: "completed",
      completed: true,
    })
  })
})

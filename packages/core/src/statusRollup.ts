/** The docs/plans/STATUS.md roll-up board: locating, reading, classifying and writing a plan's row. */
import { mkdir, writeFile } from "node:fs/promises"
import {
  completeStatusPattern,
  failedStatusPattern,
  planDirectoryPattern,
  rollupStatusLinkPattern,
  tableCellSeparatorPattern,
  tableDelimiterCellPattern,
  trailingLineBreaksPattern,
} from "./patterns.ts"
import { PLAN_ROLLUP_RECORD, PLAN_STATUS_DOCUMENT, plansDirPath, rollupPath } from "./planPaths.ts"
import { normalizePlanStatus } from "./planStatus.ts"
import { documentLineEnding, readRecordOr, readRecordText } from "./status.ts"
import type { PlanStatus } from "./types.ts"

/** Columns of the roll-up table: Plan, Title, Status, Tasks, Outcome and Status doc. */
const ROLLUP_COLUMNS = 6
/** The roll-up table's header row, written when a board has no roll-up table yet. */
const ROLLUP_HEADER = "| Plan | Title | Status | Tasks | Outcome | Status doc |"
/** The GFM delimiter row under {@link ROLLUP_HEADER}, one cell per roll-up column. */
const ROLLUP_DELIMITER = `|${"---|".repeat(ROLLUP_COLUMNS)}`
/** Title of a roll-up board the host creates. */
const ROLLUP_TITLE = "# Plans"
/** Roll-up cell indices from {@link rollupCells} (cell 0 is the empty edge before the leading pipe). */
const ROLLUP_NUMBER_CELL = 1
const ROLLUP_TITLE_CELL = 2
const ROLLUP_STATUS_CELL = 3
const ROLLUP_TASKS_CELL = 4

/** The roll-up board cell for a completed plan. */
const ROLLUP_COMPLETE = "✅ Complete"

/**
 * The trimmed inner cells of one GFM table line: split only on unescaped pipes,
 * so a cell's `\|` stays inside it with its escape intact, and without the
 * empty edges outside a leading and a closing pipe.
 */
function tableLineCells(line: string): string[] {
  const cells = line.trim().split(tableCellSeparatorPattern)
  let choice4: 0 | 1
  if (cells[0] === "") {
    choice4 = 1
  } else {
    choice4 = 0
  }
  let choice5: -1 | undefined
  if (cells.length > 1 && cells.at(-1) === "") {
    choice5 = -1
  } else {
    choice5 = undefined
  }
  return cells.slice(choice4, choice5).map((cell) => cell.trim())
}

/**
 * The cells of one roll-up table line, led by an empty cell standing for the
 * edge before the leading pipe, so every row — with or without a leading or a
 * closing pipe — shares the same cell indices; `undefined` for a line with
 * fewer than {@link ROLLUP_COLUMNS} inner cells, such as a narrower legend table.
 */
function rollupCells(line: string): string[] | undefined {
  const inner = tableLineCells(line)
  if (inner.length >= ROLLUP_COLUMNS) {
    return ["", ...inner]
  }
  return undefined
}

/**
 * The plan a roll-up row names: the slug in its status-doc link, else a Title
 * cell that is itself a plan directory name; `undefined` for a hand-written
 * row that names no plan.
 */
function rollupRowPlan(cells: string[]): string | undefined {
  for (const cell of cells.slice(ROLLUP_TITLE_CELL + 1)) {
    const slug = rollupStatusLinkPattern.exec(cell)?.groups?.slug
    if (slug !== undefined) {
      return slug
    }
  }
  const title = cells[ROLLUP_TITLE_CELL]
  if (planDirectoryPattern.test(title)) {
    return title
  }
  return undefined
}

/** Where a plan's roll-up row is: its line index, absent, or ambiguous between several rows. */
type BoardRowLocation =
  | { kind: "row"; index: number; cells: string[] }
  | { kind: "missing" }
  | { kind: "ambiguous"; rows: number }

/** A board row's location, or why the board itself could not be read. */
type RollupRowLocation = BoardRowLocation | { kind: "unreadable"; code: string }

/** One read of `docs/plans/STATUS.md`, shared across dependency checks in the same pass. */
type RollupBoard =
  | { readonly kind: "missing" }
  | { readonly kind: "unreadable"; readonly code: string }
  | { readonly kind: "lines"; readonly lines: readonly string[] }

/**
 * Locate a plan's row by its full slug. A row naming no plan is used by plan
 * number only when it is the board's sole row with that number; any other
 * shared number, or several rows naming the same plan, is ambiguous so the
 * caller fails closed instead of reading or overwriting another plan's row.
 */
function locateRollupRow(lines: readonly string[], slug: string): BoardRowLocation {
  const [number] = slug.split("-")
  const named: { index: number; cells: string[] }[] = []
  const numbered: { index: number; cells: string[]; plan?: string }[] = []
  for (const [index, line] of lines.entries()) {
    const cells = rollupCells(line)
    if (cells !== undefined) {
      const plan = rollupRowPlan(cells)
      if (plan === slug) {
        named.push({ index, cells })
      }
      if (cells[ROLLUP_NUMBER_CELL] === number) {
        numbered.push({ index, cells, plan })
      }
    }
  }
  if (named.length > 1) {
    return { kind: "ambiguous", rows: named.length }
  }
  if (named.length === 1) {
    return { kind: "row", ...named[0] }
  }
  const anonymous = numbered.filter((row) => row.plan === undefined)
  if (anonymous.length === 0) {
    return { kind: "missing" }
  }
  if (numbered.length > 1) {
    return { kind: "ambiguous", rows: numbered.length }
  }
  return { kind: "row", index: anonymous[0].index, cells: anonymous[0].cells }
}

/** Whether a table line is a GFM delimiter row: every cell is dashes with optional alignment colons. */
function tableDelimiterRow(line: string): boolean {
  const inner = tableLineCells(line)
  return inner.length > 0 && inner.every((cell) => tableDelimiterCellPattern.test(cell))
}

/**
 * The index of the last line of the board's first roll-up table — a header row
 * followed by a delimiter row, then every contiguous pipe line — or
 * `undefined` when the board has no such table.
 */
function rollupTableEnd(lines: string[]): number | undefined {
  const header = lines.findIndex(
    (line, index) =>
      rollupCells(line) !== undefined &&
      index + 1 < lines.length &&
      tableDelimiterRow(lines[index + 1]),
  )
  if (header === -1) {
    return undefined
  }
  let end = header + 1
  while (end + 1 < lines.length && lines[end + 1].trimStart().startsWith("|")) {
    end += 1
  }
  return end
}

/** A new roll-up table holding `rows`, its lines joined and terminated with `eol`. */
function rollupTable(eol: string, ...rows: string[]): string {
  return [ROLLUP_HEADER, ROLLUP_DELIMITER, ...rows].map((line) => `${line}${eol}`).join("")
}

/**
 * The board text with a new row inside its roll-up table, directly after the
 * table's last line, so a later section such as a legend stays below it;
 * without a table, a new table holding the row is appended at the end after a
 * blank line, so it never runs on as part of the preceding paragraph. The
 * board's line ending is kept.
 */
function boardWithRow(text: string, row: string): string {
  const eol = documentLineEnding(text)
  const lines = text.split("\n")
  const end = rollupTableEnd(lines)
  if (end === undefined) {
    const body = text.replace(trailingLineBreaksPattern, "")
    let choice6: string
    if (body === "") {
      choice6 = ""
    } else {
      choice6 = `${body}${eol}${eol}`
    }
    return `${choice6}${rollupTable(eol, row)}`
  }
  let carriageReturn: "" | "\r"
  if (eol === "\r\n") {
    carriageReturn = "\r"
  } else {
    carriageReturn = ""
  }
  if (end === lines.length - 1) {
    // The table ends the file without a line break: terminate it, then the new row.
    lines[end] = `${lines[end]}${carriageReturn}`
    lines.push(`${row}${carriageReturn}`, "")
  } else {
    lines.splice(end + 1, 0, `${row}${carriageReturn}`)
  }
  return lines.join("\n")
}

/** Read the roll-up board once so a caller checking many slugs avoids repeating disk reads. */
async function readRollupBoard(root: string): Promise<RollupBoard> {
  const text = await readRecordText(rollupPath(root))
  if (text === undefined) {
    return { kind: "missing" }
  }
  if (typeof text !== "string") {
    return { kind: "unreadable", code: text.unreadable }
  }
  return { kind: "lines", lines: text.split("\n") }
}

/** Locate `slug`'s row inside an already-read {@link RollupBoard}. */
function rollupRowFromBoard(board: RollupBoard, slug: string): RollupRowLocation {
  if (board.kind !== "lines") {
    return board
  }
  return locateRollupRow(board.lines, slug)
}

/** The location of a plan's row in the roll-up board, `missing` without a board, `unreadable` with its code. */
async function readRollupRow(root: string, slug: string): Promise<RollupRowLocation> {
  return rollupRowFromBoard(await readRollupBoard(root), slug)
}

/**
 * Classify a roll-up status cell. Only the explicit completion pattern reads as
 * `completed`, so an unrecognized cell can never release a dependent plan.
 */
function rollupCellStatus(cell: string): PlanStatus {
  if (completeStatusPattern.test(cell)) {
    return "completed"
  }
  if (failedStatusPattern.test(cell)) {
    return "failed"
  }
  if (normalizePlanStatus(cell) === "in_progress") {
    return "in_progress"
  }
  return "todo"
}

/**
 * Update the plan's row in the `docs/plans/STATUS.md` roll-up board, appending
 * one when it is missing, creating the board when necessary so both completion
 * records are always present.
 * @throws {Error} When several rows could belong to the plan, rather than
 *   overwriting another plan's row.
 */
async function recordRollupRow(
  root: string,
  slug: string,
  status: string,
  tasks: string,
): Promise<void> {
  const path = rollupPath(root)
  const [number] = slug.split("-")
  // Read once per invocation: appending must see the row a prior plan added.
  await mkdir(plansDirPath(root), { recursive: true })
  const text = await readRecordOr(path, `${ROLLUP_TITLE}\n\n${rollupTable("\n")}`)
  const lines = text.split("\n")
  const location = locateRollupRow(lines, slug)
  if (location.kind === "ambiguous") {
    throw new Error(
      `refused: ${PLAN_ROLLUP_RECORD} has ${location.rows} rows that could belong to ${slug}; give each plan one row naming its status doc`,
    )
  }
  if (location.kind === "row") {
    const { cells } = location
    cells[ROLLUP_STATUS_CELL] = status
    cells[ROLLUP_TASKS_CELL] = tasks
    // Rebuild from the inner cells, each with its escapes unchanged, closing with one pipe
    // even for a row written without one and keeping a CRLF board's carriage return.
    let carriageReturn: "" | "\r"
    if (lines[location.index].endsWith("\r")) {
      carriageReturn = "\r"
    } else {
      carriageReturn = ""
    }
    lines[location.index] = `| ${cells.slice(1).join(" | ")} |${carriageReturn}`
    await writeFile(path, lines.join("\n"))
    return
  }
  // Board present but no row for this plan: add one inside the table so the
  // two records stay aligned at completion.
  const row = `| ${number} | ${slug} | ${status} | ${tasks} | — | [status](${slug}/${PLAN_STATUS_DOCUMENT}) |`
  await writeFile(path, boardWithRow(text, row))
}

export type { RollupBoard, RollupRowLocation }
export {
  ROLLUP_COMPLETE,
  ROLLUP_STATUS_CELL,
  readRollupBoard,
  readRollupRow,
  recordRollupRow,
  rollupCellStatus,
  rollupRowFromBoard,
}

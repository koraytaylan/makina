/** The docs/plans/STATUS.md roll-up board: locating, reading, classifying and writing a plan's row. */
import { mkdir } from "node:fs/promises"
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
import { documentLineEnding, readRecordOr, readRecordText, writeRecord } from "./status.ts"
import type { PlanStatus } from "./types.ts"

/** Room for all 9,999 numbered plans, with a full directory name twice per generated row. */
const MAX_ROLLUP_BYTES = 8_388_608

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

interface RollupRow {
  readonly kind: "row"
  readonly index: number
  readonly cells: readonly string[]
}

/** A board row and its line index, or why the lookup did not select one. */
type BoardRowLocation = RollupRow | { kind: "missing" } | { kind: "ambiguous"; rows: number }

type RollupRowLocation = BoardRowLocation | { kind: "unreadable"; code: string }

/** A number counts all its rows, but only an unnamed row can match by number. */
interface RollupRows {
  count: number
  candidate?: RollupRow
}

interface IndexedRollupBoard {
  readonly kind: "indexed"
  readonly bySlug: ReadonlyMap<string, Readonly<RollupRows>>
  readonly byNumber: ReadonlyMap<string, Readonly<RollupRows>>
}

/** One read of `docs/plans/STATUS.md`, shared across dependency checks in the same pass. */
type RollupBoard =
  | { readonly kind: "missing" }
  | { readonly kind: "unreadable"; readonly code: string }
  | IndexedRollupBoard

function addRollupMatch(rows: Map<string, RollupRows>, key: string, candidate?: RollupRow): void {
  const match = rows.get(key)
  if (match === undefined) {
    rows.set(key, { count: 1, candidate })
  } else {
    match.count += 1
    match.candidate ??= candidate
  }
}

function indexRollupBoard(lines: readonly string[]): IndexedRollupBoard {
  const bySlug = new Map<string, RollupRows>()
  const byNumber = new Map<string, RollupRows>()
  for (const [index, line] of lines.entries()) {
    const cells = rollupCells(line)
    if (cells !== undefined) {
      const slug = rollupRowPlan(cells)
      const row: RollupRow = { kind: "row", index, cells }
      const number = cells[ROLLUP_NUMBER_CELL]
      if (slug === undefined) {
        addRollupMatch(byNumber, number, row)
      } else {
        addRollupMatch(byNumber, number)
        addRollupMatch(bySlug, slug, row)
      }
    }
  }
  return { kind: "indexed", bySlug, byNumber }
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

/** Read and index the roll-up board once for the caller's current pass. */
async function readRollupBoard(root: string): Promise<RollupBoard> {
  const text = await readRecordText(rollupPath(root), MAX_ROLLUP_BYTES)
  if (text === undefined) {
    return { kind: "missing" }
  }
  if (typeof text !== "string") {
    return { kind: "unreadable", code: text.unreadable }
  }
  return indexRollupBoard(text.split("\n"))
}

/**
 * Find the exact slug first. A number can match an unnamed row only when it
 * is the sole row with that number. Duplicate slugs and competing numbered
 * rows are ambiguous, so neither reading nor writing can pick one of them.
 */
function locateRollupRow(board: IndexedRollupBoard, slug: string): BoardRowLocation {
  const [number] = slug.split("-", 1)
  const match = board.bySlug.get(slug) ?? board.byNumber.get(number)
  if (match?.candidate === undefined) {
    return { kind: "missing" }
  }
  if (match.count > 1) {
    return { kind: "ambiguous", rows: match.count }
  }
  return match.candidate
}

function rollupRowFromBoard(board: RollupBoard, slug: string): RollupRowLocation {
  if (board.kind !== "indexed") {
    return board
  }
  return locateRollupRow(board, slug)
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
  const text = await readRecordOr(path, `${ROLLUP_TITLE}\n\n${rollupTable("\n")}`, MAX_ROLLUP_BYTES)
  const lines = text.split("\n")
  const location = locateRollupRow(indexRollupBoard(lines), slug)
  if (location.kind === "ambiguous") {
    throw new Error(
      `refused: ${PLAN_ROLLUP_RECORD} has ${location.rows} rows that could belong to ${slug}; give each plan one row naming its status doc`,
    )
  }
  if (location.kind === "row") {
    const cells = [...location.cells]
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
    await writeRecord(path, lines.join("\n"), MAX_ROLLUP_BYTES)
    return
  }
  // Board present but no row for this plan: add one inside the table so the
  // two records stay aligned at completion.
  const row = `| ${number} | ${slug} | ${status} | ${tasks} | — | [status](${slug}/${PLAN_STATUS_DOCUMENT}) |`
  await writeRecord(path, boardWithRow(text, row), MAX_ROLLUP_BYTES)
}

export type { RollupBoard, RollupRowLocation }
export {
  MAX_ROLLUP_BYTES,
  ROLLUP_COMPLETE,
  ROLLUP_STATUS_CELL,
  readRollupBoard,
  readRollupRow,
  recordRollupRow,
  rollupCellStatus,
  rollupRowFromBoard,
}

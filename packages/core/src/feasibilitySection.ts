import { pendingTasks } from "./planChecks.ts"
import type { Plan } from "./types.ts"

const FEASIBILITY_SECTION = /^## Feasibility\s*\n(?<body>[\s\S]*?)(?=^## |$(?![\s\S]))/mu

const TABLE_COLUMNS = 4

const TABLE_DELIMITER = /(?<!\\)\|/u

const TABLE_EDGE_PIPES = /^\||(?<!\\)\|$/gu

const TABLE_ESCAPED_PIPE = /\\\|/gu

/** A GFM delimiter row: dash cells, optionally aligned, with optional edge pipes. */
const TABLE_DELIMITER_ROW = /^\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)*\|?$/u

/** Every runnable packet needs a source-backed compatibility witness, not an escape hatch. */
function feasibilityIssue(plan: Plan): string | undefined {
  if (!plan.preflightChecks?.length) {
    return `plan ${plan.slug} must declare baseline-only preflight_checks before it can be called implementation-ready`
  }
  const section = FEASIBILITY_SECTION.exec(plan.architecture)?.groups?.body ?? ""
  const rows = feasibilityRows(section)
  for (const task of pendingTasks(plan)) {
    const matches = rows.filter((candidate) => candidate[0] === task.id)
    const [row] = matches
    if (matches.length !== 1 || !row || row.length !== TABLE_COLUMNS || row.some((cell) => !cell)) {
      return `ARCHITECTURE.md ## Feasibility must cover task '${task.id}' exactly once: task | constraints and sources | compatibility witness | preflight check`
    }
    if (!plan.preflightChecks.some((check) => check.name === row[3])) {
      return `task '${task.id}' feasibility witness names an unavailable preflight check '${row[3]}'`
    }
  }
  return staleRowIssue(plan, rows)
}

/** Rows for done or gated tasks are legitimate; a row naming no task of the plan is stale. */
function staleRowIssue(plan: Plan, rows: string[][]): string | undefined {
  const known = new Set(plan.tasks.map((task) => task.id))
  const stale = rows.find((row) => !known.has(row[0] ?? ""))
  if (!stale) {
    return undefined
  }
  return `ARCHITECTURE.md ## Feasibility row names unknown task '${stale[0] ?? ""}'; every row must name a task of this plan`
}

/**
 * Data rows of the section's first GFM table: the delimiter row follows a
 * header line, both containing an unescaped pipe, and data rows run until the first blank line or line
 * without an unescaped pipe. Edge pipes are optional, cells split on unescaped
 * pipes, and each cell is unescaped and stripped of code backticks; later
 * tables (such as resource limits) are not feasibility rows.
 */
function feasibilityRows(section: string): string[][] {
  const lines = section.split("\n").map((line) => line.trim())
  // Both rows need a pipe, so a thematic break or setext underline never starts a table.
  const delimiter = lines.findIndex(
    (line, index) =>
      TABLE_DELIMITER.test(line) &&
      TABLE_DELIMITER_ROW.test(line) &&
      TABLE_DELIMITER.test(lines[index - 1] ?? ""),
  )
  if (delimiter < 0) {
    return []
  }
  const body = lines.slice(delimiter + 1)
  const end = body.findIndex((line) => line === "" || !TABLE_DELIMITER.test(line))
  let choice: string[]
  if (end < 0) {
    choice = body
  } else {
    choice = body.slice(0, end)
  }
  return choice.map(tableCells)
}

/** Cells of one GFM table row; see {@link feasibilityRows}. */
function tableCells(line: string): string[] {
  return line
    .replace(TABLE_EDGE_PIPES, "")
    .split(TABLE_DELIMITER)
    .map((cell) => cell.replace(TABLE_ESCAPED_PIPE, "|").replaceAll("`", "").trim())
}

export { feasibilityIssue }

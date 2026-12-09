/** The rows of a work card: adding one within the bound, and changing one by its id. */
import { MAX_WORK_ROWS, type WorkRow } from "./workCardShape.ts"

/** Whether a row's agent has finished, whatever it came to. */
function rowEnded(row: WorkRow): boolean {
  return row.state === "done" || row.state === "failed" || row.state === "left"
}

/**
 * `rows` with `row` last. A full list drops its oldest ended row first; when every row is still
 * waiting or at work, the new row is not kept, since none that matters more can go.
 */
function withRow(rows: readonly WorkRow[], row: WorkRow): WorkRow[] {
  if (rows.length < MAX_WORK_ROWS) {
    return [...rows, row]
  }
  const oldest = rows.findIndex(rowEnded)
  if (oldest === -1) {
    return [...rows]
  }
  return [...rows.slice(0, oldest), ...rows.slice(oldest + 1), row]
}

/** `rows` with the row `id` replaced by what `change` makes of it; the same rows when there is none. */
function withChangedRow(
  rows: readonly WorkRow[],
  id: string,
  change: (row: WorkRow) => WorkRow,
): WorkRow[] {
  return rows.map((row) => {
    if (row.id === id) {
      return change(row)
    }
    return row
  })
}

export { rowEnded, withChangedRow, withRow }

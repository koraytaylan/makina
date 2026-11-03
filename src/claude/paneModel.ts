/**
 * The dashboard pane's model as the Claude Code mod draws it: a header, then a plan section and a
 * run section, each with its rows, the text it shows when it has none, and a line naming the rows
 * left out. The engine builds the model from the dashboard data (dashboardPane.ts) and sends it as
 * JSON through the host_command bridge tool; this module only encodes, parses and bounds it, so the
 * mod can load it inside Claude's loader.
 */

import { SUMMARY_COMMAND_NAME } from "../commandText.ts"
import { parseJsonTextOrError } from "../jsonSpans.ts"
import { isPlainRecord } from "../record.ts"

/** The id the pane opens under; the pane is the dashboard the /makina command opens. */
const PANE_ID = SUMMARY_COMMAND_NAME

/** The tab label the pane opens with. */
const PANE_TITLE = "Makina"

/** The argument /makina takes from the mod to answer with the pane model instead of the text summary. */
const PANE_REQUEST_ARGUMENT = "--pane"

/** Most rows one section shows; the rest are counted in the section's overflow line. */
const MAX_PANE_ROWS = 8

/**
 * Most characters one line of the pane keeps, the header included. With the row count it bounds the
 * model's text but not its encoded JSON: a quote or backslash takes two characters and a lone
 * surrogate six, so an escape-heavy model can pass the command text cap, which cuts it, and then
 * parsePaneModel refuses the cut text.
 */
const PANE_TEXT_CHARACTERS = 100

/** One section of the pane: its rows, the text it shows with none, and the line that counts rows left out. */
interface PaneSection {
  readonly rows: readonly string[]
  readonly empty?: string
  readonly overflow?: string
}

/** The whole pane: the header line, then the plan section and the run section. */
interface PaneModel {
  readonly header: string
  readonly plans: PaneSection
  readonly runs: PaneSection
}

/** Whether a value is one line of pane text the model may carry. */
function isPaneText(value: unknown): value is string {
  return typeof value === "string" && value.length <= PANE_TEXT_CHARACTERS
}

/** Encodes the model as the JSON text the bridge carries. */
function encodePaneModel(model: PaneModel): string {
  return JSON.stringify(model)
}

/** Parses one section, or refuses it: rows are capped and every line is bounded. */
function parseSection(value: unknown): PaneSection | undefined {
  if (!isPlainRecord(value)) {
    return undefined
  }
  const rows: unknown = value.rows
  if (!Array.isArray(rows) || rows.length > MAX_PANE_ROWS || !rows.every(isPaneText)) {
    return undefined
  }
  const { empty, overflow } = value
  if (
    (empty !== undefined && !isPaneText(empty)) ||
    (overflow !== undefined && !isPaneText(overflow))
  ) {
    return undefined
  }
  return { rows, empty, overflow }
}

/**
 * Parses the JSON the engine sent, or undefined when it is not a pane model. Any shape the mod does
 * not know, and any line over its bound, is refused rather than drawn.
 */
function parsePaneModel(text: string): PaneModel | undefined {
  const parsed = parseJsonTextOrError(text)
  if ("error" in parsed || !isPlainRecord(parsed.value)) {
    return undefined
  }
  const { header } = parsed.value
  const plans = parseSection(parsed.value.plans)
  const runs = parseSection(parsed.value.runs)
  if (!isPaneText(header) || plans === undefined || runs === undefined) {
    return undefined
  }
  return { header, plans, runs }
}

export type { PaneModel, PaneSection }
export {
  encodePaneModel,
  MAX_PANE_ROWS,
  PANE_ID,
  PANE_REQUEST_ARGUMENT,
  PANE_TEXT_CHARACTERS,
  PANE_TITLE,
  parsePaneModel,
}

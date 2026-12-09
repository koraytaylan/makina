/**
 * The dashboard pane's model as the Claude Code mod reads it: the head of the Now view (its state
 * word, counts, band, watch and failures, with the digest of its fragments, `paneNowModel.ts`) and the
 * index of every plan (`panePlanModel.ts`). The engine builds both from the checkout (`dashboardPane.ts`)
 * and sends them as JSON through the host_command bridge tool; this module only encodes, parses and
 * bounds them, so the mod can load it inside Claude's loader. The Now view's fragments, the plan
 * rows and the Queue tab are longer than one reply, so the reply carries only their heads and the mod
 * reads the rest in pages named by the digests.
 */

import { SUMMARY_COMMAND_NAME } from "../../core/src/commandText.ts"
import { parseJsonTextOrError } from "../../core/src/jsonSpans.ts"
import { hasExactKeys, isPlainRecord } from "../../core/src/record.ts"
import { type PaneNowHead, parsePaneNowHead } from "./paneNowModel.ts"
import { type PanePlanIndex, parsePlanIndex } from "./panePlanModel.ts"

/** The id the pane opens under; the pane is the dashboard the /makina command opens. */
const PANE_ID = SUMMARY_COMMAND_NAME

/** The tab label the pane opens with. */
const PANE_TITLE = "Makina"

/** The argument the mod sends its internal request command to get the pane model; a typed /makina refuses it. */
const PANE_REQUEST_ARGUMENT = "--pane"

/** The whole pane's reply: the Now view's head and the index of the plans. */
interface PaneModel {
  readonly now: PaneNowHead
  readonly plans: PanePlanIndex
}

const MODEL_KEYS = ["now", "plans"] as const satisfies readonly (keyof PaneModel)[]

/** Encodes the model as the JSON text the bridge carries, without its plan rows, which travel in pages. */
function encodePaneModel(model: PaneModel): string {
  return JSON.stringify({ ...model, plans: { ...model.plans, rows: [] } })
}

/**
 * Parses the JSON the engine sent, or undefined when it is not a pane model. Any shape the mod does
 * not know, any key it does not expect, and any line over its bound is refused rather than drawn.
 */
function parsePaneModel(text: string): PaneModel | undefined {
  const parsed = parseJsonTextOrError(text)
  if (
    "error" in parsed ||
    !isPlainRecord(parsed.value) ||
    !hasExactKeys(parsed.value, MODEL_KEYS)
  ) {
    return undefined
  }
  const now = parsePaneNowHead(parsed.value.now)
  const plans = parsePlanIndex(parsed.value.plans)
  if (now === undefined || plans === undefined) {
    return undefined
  }
  return { now, plans }
}

export type { PaneModel }
export { encodePaneModel, PANE_ID, PANE_REQUEST_ARGUMENT, PANE_TITLE, parsePaneModel }

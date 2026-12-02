/**
 * A task card's log on the dashboard pane's wire: the newest lines a card draws, each a known kind
 * and bounded text. Pure and mod-loadable, so the pane's parser and the engine share one bound.
 */

import { isPlainRecord } from "../../core/src/record.ts"
import { MAX_CARD_LOG_LINES, type TaskLogKind } from "../../core/src/taskLog.ts"
import { hasOnlyKeys, isPaneText } from "./paneFields.ts"

/** One line of a card's log: what it reports and its bounded text. */
interface PaneLogLine {
  readonly kind: TaskLogKind
  readonly text: string
}

const LOG_LINE_KEYS: ReadonlySet<string> = new Set(["kind", "text"])

/** Parses a card's log, or refuses it: at most {@link MAX_CARD_LOG_LINES} lines of a known kind and bounded text. */
function parseLog(value: unknown): readonly PaneLogLine[] | undefined {
  if (!(Array.isArray(value) && value.length <= MAX_CARD_LOG_LINES)) {
    return undefined
  }
  const lines = value.map((line): PaneLogLine | undefined => {
    if (!(isPlainRecord(line) && hasOnlyKeys(line, LOG_LINE_KEYS))) {
      return undefined
    }
    const { kind, text } = line
    const known = kind === "stage" || kind === "output" || kind === "queued"
    if (!(known && isPaneText(text))) {
      return undefined
    }
    return { kind, text }
  })
  const parsed = lines.filter((line): line is PaneLogLine => line !== undefined)
  if (parsed.length !== lines.length) {
    return undefined
  }
  return parsed
}

export type { PaneLogLine }
export { parseLog }

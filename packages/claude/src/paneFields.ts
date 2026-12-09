/**
 * The bounds of the dashboard pane's wire and the guards that hold a parsed value to them, shared by
 * the pane model and its plan rows. Pure, so the mod can load them.
 */

import { printableStart } from "../../core/src/excerpt.ts"

/**
 * Most characters one line of the pane keeps, the header and a task title included. The pane text is
 * well formed before it is encoded, so a lone surrogate cannot expand to six characters under JSON.
 */
const PANE_TEXT_CHARACTERS = 160

/** Most characters of a row's short fields: a task's id, stage and model, a plan's status and progress, and their clocks and token totals. */
const PANE_FIELD_CHARACTERS = 32

/**
 * Most characters of why a blocked plan cannot start: never drawn as a pane line, it is shown when
 * the plan's button is pressed, and keeps a plan row far under one command reply.
 */
const PANE_REASON_CHARACTERS = 600

/** The hex characters of a plan index's digest. */
const PANE_DIGEST_CHARACTERS = 16
const PANE_DIGEST_PATTERN = new RegExp(`^[0-9a-f]{${PANE_DIGEST_CHARACTERS}}$`, "u")

/**
 * `text` as one printable line of at most `limit` characters, well formed so a lone surrogate cannot
 * expand to six characters under JSON. A line over the bound keeps its start and ends in a cut mark,
 * since a pane line is read from its start and a middle cut would hide what it is about.
 */
function paneText(text: string, limit = PANE_TEXT_CHARACTERS): string {
  return printableStart(text, limit).toWellFormed()
}

/** Whether a value is one line of pane text the model may carry. */
function isPaneText(value: unknown): value is string {
  return typeof value === "string" && value.length <= PANE_TEXT_CHARACTERS
}

/** Whether a value is absent or a short field within its bound. */
function isOptionalField(value: unknown): value is string | undefined {
  return value === undefined || (typeof value === "string" && value.length <= PANE_FIELD_CHARACTERS)
}

/** Whether a value is absent or one line of pane text. */
function isOptionalText(value: unknown): value is string | undefined {
  return value === undefined || isPaneText(value)
}

/** Whether every own key of a record is one of `keys`, so a misspelled key is refused. */
function hasOnlyKeys(value: Record<string, unknown>, keys: ReadonlySet<string>): boolean {
  return Object.keys(value).every((key) => keys.has(key))
}

/** Whether a value is a digest as the engine spells one. */
function isPaneDigest(value: unknown): value is string {
  return typeof value === "string" && PANE_DIGEST_PATTERN.test(value)
}

export {
  hasOnlyKeys,
  isOptionalField,
  isOptionalText,
  isPaneDigest,
  isPaneText,
  PANE_DIGEST_CHARACTERS,
  PANE_FIELD_CHARACTERS,
  PANE_REASON_CHARACTERS,
  PANE_TEXT_CHARACTERS,
  paneText,
}

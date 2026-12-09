/**
 * The progress band as the Claude Code mod draws it (P5-D2): the active run's plan, stage and task
 * counts as one bounded line, and a line naming unreadable plan state. The engine builds the model
 * (progressBand.ts) and answers the mod's band request with it as JSON, or with null when no run
 * is active; this module only encodes and parses it, so the mod can load it inside Claude's loader.
 */

import { parseJsonTextOrError } from "../../core/src/jsonSpans.ts"
import { isPlainRecord } from "../../core/src/record.ts"
import { hasOnlyKeys } from "./paneFields.ts"

/** The argument the mod sends its internal request command to get the band reading; a typed /makina refuses it. */
const BAND_REQUEST_ARGUMENT = "--band"

/** Most characters one line of the band keeps; the engine bounds its lines and the mod refuses longer ones. */
const BAND_TEXT_CHARACTERS = 120

/** What the band shows while a run is active: its line, and the line naming unreadable plan state when there is one. */
interface BandModel {
  readonly text: string
  readonly unreadable?: string
}

/**
 * What the mod last read: no active run (the band draws nothing), an active run's model, or a reply
 * the mod could not use, which the band names instead of showing an idle band it cannot vouch for.
 */
type BandReading =
  | { readonly kind: "idle" }
  | { readonly kind: "active"; readonly model: BandModel }
  | { readonly kind: "unavailable" }

/** Encodes the model as the JSON text the bridge carries; no active run encodes as null. */
function encodeBandModel(model: BandModel | undefined): string {
  return JSON.stringify(model ?? null)
}

/** A band model's fields; `unreadable` may be absent. */
const BAND_KEYS: ReadonlySet<string> = new Set(["text", "unreadable"])

/** Whether a value is one line of band text the model may carry. */
function isBandText(value: unknown): value is string {
  return typeof value === "string" && value.length <= BAND_TEXT_CHARACTERS
}

/**
 * Reads the engine's reply as a band reading. Null is the idle reading; any text that is not a band
 * model, carries a key it does not have or a line over its bound, is unavailable rather than drawn.
 */
function parseBandReading(text: string): BandReading {
  const parsed = parseJsonTextOrError(text)
  if ("error" in parsed) {
    return { kind: "unavailable" }
  }
  if (parsed.value === null) {
    return { kind: "idle" }
  }
  if (!(isPlainRecord(parsed.value) && hasOnlyKeys(parsed.value, BAND_KEYS))) {
    return { kind: "unavailable" }
  }
  const { text: line, unreadable } = parsed.value
  if (!isBandText(line) || (unreadable !== undefined && !isBandText(unreadable))) {
    return { kind: "unavailable" }
  }
  return { kind: "active", model: { text: line, unreadable } }
}

export type { BandModel, BandReading }
export { BAND_REQUEST_ARGUMENT, BAND_TEXT_CHARACTERS, encodeBandModel, parseBandReading }

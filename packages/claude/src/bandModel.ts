/**
 * The progress band as the Claude Code mod draws it: the first block of the Now view as one line (its
 * subject, its current step and its sentence, with the tally bar and counter while tasks run). The
 * engine builds the band from the view (`progressBand.ts`) and answers the mod's band request with it as
 * JSON, or with null when nothing is under way; this module only encodes and parses it, so the mod can
 * load it inside Claude's loader. The parse is the one the pane's head uses for its own band.
 */

import { parseJsonTextOrError } from "../../core/src/jsonSpans.ts"
import type { NowBand } from "../../core/src/nowViewTypes.ts"
import { parseBand } from "./paneNowShapes.ts"

/** The argument the mod sends its internal request command to get the band reading; a typed /makina refuses it. */
const BAND_REQUEST_ARGUMENT = "--band"

/**
 * What the mod last read: nothing under way (the band draws nothing), the first block's band, or a reply
 * the mod could not use, which the band names instead of showing an idle band it cannot vouch for.
 */
type BandReading =
  | { readonly kind: "idle" }
  | { readonly kind: "active"; readonly band: NowBand }
  | { readonly kind: "unavailable" }

/** Encodes the band as the JSON text the bridge carries; nothing under way encodes as null. */
function encodeBandModel(band: NowBand | undefined): string {
  return JSON.stringify(band ?? null)
}

/**
 * Reads the engine's reply as a band reading. Null is the idle reading; any text that is not a band,
 * carries a key it does not have or a line over its bound, is unavailable rather than drawn.
 */
function parseBandReading(text: string): BandReading {
  const parsed = parseJsonTextOrError(text)
  if ("error" in parsed) {
    return { kind: "unavailable" }
  }
  if (parsed.value === null) {
    return { kind: "idle" }
  }
  const band = parseBand(parsed.value)
  if (band === undefined) {
    return { kind: "unavailable" }
  }
  return { kind: "active", band }
}

export type { BandReading }
export { BAND_REQUEST_ARGUMENT, encodeBandModel, parseBandReading }

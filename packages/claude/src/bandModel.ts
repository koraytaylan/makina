/**
 * The progress band as the Claude Code mod reads it: the engine answers the band request with an
 * envelope, the first block of the Now view as one line (its subject, its current step and its sentence,
 * with the tally bar and counter while tasks run) or null when nothing is under way, the reasons the
 * view gives for opening the pane (`opens`), and the pace the engine redraws at (`pace`). The engine
 * builds it from the view (`progressBand.ts`); this module only encodes and parses it, so the mod can
 * load it inside Claude's loader. The band is the one the pane's head parses for its own band.
 */

import { parseJsonTextOrError } from "../../core/src/jsonSpans.ts"
import { MAX_NOW_BLOCKS } from "../../core/src/nowViewBounds.ts"
import { isActiveWork } from "../../core/src/nowViewOpen.ts"
import type { NowBand, NowView } from "../../core/src/nowViewTypes.ts"
import { PANE_NOW_TEXT_CHARACTERS, parseBand } from "./paneNowShapes.ts"
import { listOf, optional, parseShape, required, type Shape, textOf, wordOf } from "./paneShape.ts"

/** The argument the mod sends its internal request command to get the band reading; a typed /makina refuses it. */
const BAND_REQUEST_ARGUMENT = "--band"

/**
 * How often the engine asks the mod to redraw: `live` while a block's clock runs (work or repair), `quiet`
 * otherwise. The mod starts no timer of its own; the pace says what the engine does, for tests and the
 * debug log.
 */
const BAND_PACES = ["live", "quiet"] as const
type BandPace = (typeof BAND_PACES)[number]

/** What the engine answers the band request with: the band or none, the pane's open reasons and the pace. */
interface BandEnvelope {
  readonly band: NowBand | null
  readonly opens: readonly string[]
  readonly pace: BandPace
  readonly incomplete?: true
}

/**
 * What the mod last read: nothing under way (the band draws nothing), the first block's band, or a reply
 * the mod could not use, which the band names instead of showing an idle band it cannot vouch for. A
 * reading that is not unavailable carries the reasons to open the pane and the engine's pace.
 */
type BandReading =
  | {
      readonly kind: "idle"
      readonly opens: readonly string[]
      readonly pace: BandPace
      readonly incomplete?: true
    }
  | {
      readonly kind: "active"
      readonly band: NowBand
      readonly opens: readonly string[]
      readonly pace: BandPace
      readonly incomplete?: true
    }
  | { readonly kind: "unavailable" }

const ENVELOPE_SHAPE: Shape<BandEnvelope> = {
  band: required((value) => value === null || parseBand(value) !== undefined),
  opens: required(listOf(textOf(PANE_NOW_TEXT_CHARACTERS), MAX_NOW_BLOCKS)),
  pace: required(wordOf(BAND_PACES)),
  incomplete: optional((value) => value === true),
}

/** Encodes the envelope as the JSON text the bridge carries; nothing under way encodes its band as null. */
function encodeBandModel(envelope: BandEnvelope): string {
  return JSON.stringify(envelope)
}

/**
 * Reads the engine's reply as a band reading. A reply that is not an envelope (a bare band or a null of
 * an older engine, a key it does not have, a missing one, a line over its bound, a list over its count
 * or a word it does not know) is unavailable rather than drawn.
 */
function parseBandReading(text: string): BandReading {
  const parsed = parseJsonTextOrError(text)
  if ("error" in parsed) {
    return { kind: "unavailable" }
  }
  const envelope = parseShape(parsed.value, ENVELOPE_SHAPE)
  if (envelope === undefined) {
    return { kind: "unavailable" }
  }
  const { band, opens, pace, incomplete } = envelope
  if (band === null) {
    return { kind: "idle", opens, pace, ...(incomplete === true && { incomplete: true }) }
  }
  return { kind: "active", band, opens, pace, ...(incomplete === true && { incomplete: true }) }
}

/** The redraw pace called for by a view: live while any block is working or repairing, quiet otherwise. */
function bandPaceOf(view: Pick<NowView, "blocks">): BandPace {
  if (view.blocks.some(isActiveWork)) {
    return "live"
  }
  return "quiet"
}

/** Derive a `BandReading` directly from an already-fetched `NowView`, avoiding a second `--band` call. */
function bandReadingFromView(
  view: Pick<NowView, "blocks" | "band" | "opens" | "failures">,
): Exclude<BandReading, { kind: "unavailable" }> {
  const pace = bandPaceOf(view)
  let incompleteField: { readonly incomplete: true } | undefined
  if (view.failures.length > 0) {
    incompleteField = { incomplete: true }
  }
  if (view.band === undefined) {
    return { kind: "idle", opens: view.opens, pace, ...incompleteField }
  }
  return { kind: "active", band: view.band, opens: view.opens, pace, ...incompleteField }
}

export type { BandEnvelope, BandPace, BandReading }
export {
  BAND_PACES,
  BAND_REQUEST_ARGUMENT,
  bandPaceOf,
  bandReadingFromView,
  encodeBandModel,
  parseBandReading,
}

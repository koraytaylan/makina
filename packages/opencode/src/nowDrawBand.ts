/**
 * The footer's line for work that is not a run: the Now view's band, as the subject, the step, the
 * counter and the view's own text, in the tone of its rail. Pure.
 */

import { truncateLabel } from "@makina/core/dashboardWaveLabels.ts"
import type { NowBand } from "@makina/core/nowViewTypes.ts"
import { type Piece, piece } from "./nowDrawText.ts"
import { toneHue } from "./nowDrawTone.ts"

/** The most columns the band gives its subject, so a long title never pushes the rest off the footer. */
const BAND_SUBJECT_WIDTH = 32

/** The separator between the band's parts. */
const BAND_SEPARATOR = " · "

/** The pieces before the bar: the subject bold, then the step in the tone's color. */
function bandHead(band: NowBand): Piece[] {
  return [
    piece(truncateLabel(band.subject, BAND_SUBJECT_WIDTH), "text", { bold: true }),
    piece(`${BAND_SEPARATOR}${band.step}${BAND_SEPARATOR}`, toneHue(band.tone, band.step)),
  ]
}

/** The pieces after the bar: the counter dim, then the view's text in the tone's color. */
function bandTail(band: NowBand): Piece[] {
  const tail = [piece(band.text, toneHue(band.tone, band.step))]
  if (band.progress === undefined) {
    return tail
  }
  return [piece(` ${band.progress.counter}${BAND_SEPARATOR}`, "muted"), ...tail]
}

export { bandHead, bandTail }

/**
 * The progress band's model: the first block of the Now view as one line. The engine answers the band
 * request with the encoded band, so the mod never reads plan state itself. The view is the one the pane
 * draws, read from the same inputs (the run board's cards in place of a stage record on disk), so the band
 * and the pane never disagree about what is under way. The band never asks the tracker: it is read at
 * every redraw of every interactive session and names only work makina already took, so the tracker's
 * open items are handed over as none.
 */

import { checkoutRoot } from "@makina/core/dashboard.ts"
import { nowView } from "@makina/core/nowView.ts"
import { loadNowViewInputs } from "@makina/core/nowViewLoad.ts"
import type { NowBand } from "@makina/core/nowViewTypes.ts"
import { encodeBandModel } from "./bandModel.ts"
import { cutText } from "./paneNow.ts"
import { PANE_NOW_TEXT_CHARACTERS } from "./paneNowShapes.ts"
import { boardStageRecord } from "./runBoard.ts"

/** The band of the checkout at `root` as of `now`, its lines cut to the wire's bound; none when nothing is under way. */
async function nowBand(root: string, now = Date.now()): Promise<NowBand | undefined> {
  const inputs = await loadNowViewInputs(root, {
    now,
    work: undefined,
    stageRecord: (slug) => boardStageRecord(slug, now),
  })
  const { band } = nowView(inputs, now)
  if (band === undefined) {
    return undefined
  }
  return cutText(band, PANE_NOW_TEXT_CHARACTERS) as NowBand
}

/** The encoded band answer for the session's checkout. */
async function progressBandReply(projectDir: string): Promise<string> {
  return encodeBandModel(await nowBand(await checkoutRoot(projectDir)))
}

export { nowBand, progressBandReply }

/**
 * The progress band's model: the first block of the Now view as one line, with the reasons the view
 * gives for opening the pane and the pace the engine redraws at. The engine answers the band request
 * with it, so the mod never reads plan state itself. The view is the one the pane draws, read from the
 * same inputs (the run board's cards in place of a stage record on disk), so the band and the pane
 * never disagree about what is under way. The band never asks the tracker: it is read at every redraw of
 * every interactive session and names only work makina already took, so the tracker's open items are
 * handed over as none.
 */

import { nowView } from "@makina/core/nowView.ts"
import { loadNowViewInputs } from "@makina/core/nowViewLoad.ts"
import { type BandEnvelope, encodeBandModel } from "./bandModel.ts"
import { cachedCheckoutRoot } from "./checkoutRootCache.ts"
import { cutText, panePlanPoll } from "./paneNow.ts"
import { PANE_NOW_TEXT_CHARACTERS } from "./paneNowShapes.ts"
import { recordRedrawPace, redrawPaceOf } from "./redrawPace.ts"
import { boardStageRecord } from "./runBoard.ts"

/**
 * The band envelope of the checkout at `root` as of `now`, its lines cut to the wire's bound: the first
 * block's band (none when nothing is under way), the view's open reasons and the pace its blocks call for.
 */
async function nowBandEnvelope(root: string, now = Date.now()): Promise<BandEnvelope> {
  const inputs = await loadNowViewInputs(root, {
    planPoll: panePlanPoll(),
    bandAt: now,
    now,
    work: undefined,
    stageRecord: (slug) => boardStageRecord(slug, now),
  })
  const view = nowView(inputs, now)
  return cutText(
    {
      band: view.band ?? null,
      opens: view.opens,
      pace: redrawPaceOf(view),
      ...(view.failures.length > 0 && { incomplete: true as const }),
    },
    PANE_NOW_TEXT_CHARACTERS,
  ) as BandEnvelope
}

/** The encoded band answer for the session's checkout; it records the pace its view calls for. */
async function progressBandReply(projectDir: string): Promise<string> {
  const envelope = await nowBandEnvelope(await cachedCheckoutRoot(projectDir))
  recordRedrawPace(envelope.pace)
  return encodeBandModel(envelope)
}

export { nowBandEnvelope, progressBandReply }

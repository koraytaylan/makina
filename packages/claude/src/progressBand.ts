/**
 * The progress band's model built from the run progress the OpenCode progress view reads (P5-D2).
 * A band is shown only while the session's run may be live, the same notion the dashboard pane uses
 * for its live tasks; the model names the plan, the run's phase and its task counts. The engine
 * answers the band request with the encoded model, so the mod never reads plan state itself.
 */

import { checkoutRoot } from "@makina/core/dashboard.ts"
import { executionMayBeLive } from "@makina/core/dashboardRun.ts"
import { RUN_STATE_LABELS } from "@makina/core/dashboardTypes.ts"
import { truncateReason } from "@makina/core/dashboardWaveLabels.ts"
import { printableExcerpt } from "@makina/core/excerpt.ts"
import {
  type FactoryProgressSnapshot,
  loadFactoryProgress,
  renderProgress,
} from "@makina/core/factoryProgress.ts"
import { BAND_TEXT_CHARACTERS, type BandModel, encodeBandModel } from "./bandModel.ts"

/** Separates the parts of the band's line: plan, phase, task counts. */
const BAND_SEPARATOR = " · "

/** The band model of one session's latest run progress, or undefined when no run may be live. */
function progressBandModel(progress: FactoryProgressSnapshot | undefined): BandModel | undefined {
  if (progress === undefined || !executionMayBeLive(RUN_STATE_LABELS[progress.phase])) {
    return undefined
  }
  const text = printableExcerpt(
    [progress.slug, RUN_STATE_LABELS[progress.phase], renderProgress(progress)].join(
      BAND_SEPARATOR,
    ),
    BAND_TEXT_CHARACTERS,
  )
  if (progress.readError === undefined) {
    return { text }
  }
  const unreadable = `unreadable: ${truncateReason(progress.readError)}`
  return { text, unreadable: printableExcerpt(unreadable, BAND_TEXT_CHARACTERS) }
}

/**
 * The encoded band answer for the session's checkout. Without a session id the run cannot be found,
 * so the request rejects rather than answering idle.
 */
async function progressBandReply(
  projectDir: string,
  sessionId: string | undefined,
): Promise<string> {
  if (sessionId === undefined) {
    throw new Error("no Claude Code session id to find this session's run")
  }
  const root = await checkoutRoot(projectDir)
  return encodeBandModel(progressBandModel(await loadFactoryProgress(root, sessionId)))
}

export { progressBandModel, progressBandReply }

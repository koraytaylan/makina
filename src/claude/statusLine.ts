/**
 * The one-line status the Claude Code mod pins under the prompt (D5). The engine derives it from
 * the same run snapshot the OpenCode footer reads, and the mod only shows the text it receives, so
 * the mod never decides a run's state.
 */

import { checkoutRoot } from "../dashboard.ts"
import { REASON_RUN_STATES } from "../dashboardRun.ts"
import { RUN_STATE_LABELS } from "../dashboardTypes.ts"
import { truncateReason } from "../dashboardWaveLabels.ts"
import { printableExcerpt } from "../excerpt.ts"
import {
  type FactoryProgressSnapshot,
  loadFactoryProgress,
  renderProgress,
} from "../factoryProgress.ts"
import { MAX_STATUS_LINE_CHARACTERS } from "./bridgeProtocol.ts"

/** Separator between the parts of a status line. */
const STATUS_SEPARATOR = " · "

/**
 * The status line for one session's latest run, or undefined when it has none, so the mod clears
 * the status instead of pinning an idle line. A run in a
 * reason state (stopped, failed, interrupted, unverified) names its cause after its progress.
 * Counts from an unreadable plan record are qualified in every phase, never pinned as healthy. The
 * line is bounded by length, since the bridge refuses a longer one and display-width caps let
 * zero-width marks through. Its control characters are made printable, so it stays one line
 * whatever the run's error text holds.
 */
function statusLineText(progress: FactoryProgressSnapshot | undefined): string | undefined {
  if (progress === undefined) {
    return undefined
  }
  const parts = [RUN_STATE_LABELS[progress.phase], renderProgress(progress)]
  if (progress.reason && REASON_RUN_STATES.has(progress.phase)) {
    parts.push(truncateReason(progress.reason))
  }
  if (progress.readError !== undefined) {
    parts.push(`unreadable: ${truncateReason(progress.readError)}`)
  }
  return printableExcerpt(parts.join(STATUS_SEPARATOR), MAX_STATUS_LINE_CHARACTERS)
}

/**
 * Reads the status line for the session's checkout, undefined when it has no run. A session id is
 * required to find its run, so without one the read rejects rather than reporting no run.
 */
async function readStatusLine(
  projectDir: string,
  sessionId: string | undefined,
): Promise<string | undefined> {
  if (sessionId === undefined) {
    throw new Error("no Claude Code session id to find this session's run")
  }
  const root = await checkoutRoot(projectDir)
  return statusLineText(await loadFactoryProgress(root, sessionId))
}

export { readStatusLine, statusLineText }

/**
 * The Claude Code mod's status refresh: the status line pinned under the prompt, and the redraw of
 * the dashboard pane and progress band that runs on the same tick and after every delivered request.
 */

import { plainCauseText, refusalReason } from "../errorMessage.ts"
import { ignoreRejection } from "../noop.ts"
import { BRIDGE_STATUS_TOOL, statusUnavailableLine } from "./bridgeProtocol.ts"
import { parseHostStatusLine, parseToolPayload } from "./bridgeReplies.ts"
import { MOD_REQUEST_COMMAND_NAME } from "./commandCatalog.ts"
import { advancePaneSpinner, refreshOpenPane } from "./modPane.ts"
import { callBridgeTool, readBridgeToken, runCommandInEngine } from "./modSupport.ts"
import type { ModHookContext } from "./modTypes.js"
import { refreshProgressBand } from "./progressBandHook.ts"

/** How often the mod asks the engine for the status line the prompt shows; a run's progress stays current at this pace. */
const STATUS_REFRESH_MS = 1000

/**
 * The line the engine reports for the prompt. A reply that cannot be read or is refused is the
 * unavailable line instead, so a stale line is never shown as current.
 */
async function fetchStatusLine($: ModHookContext): Promise<string> {
  try {
    const token = await readBridgeToken($)
    const reply = parseHostStatusLine(
      parseToolPayload(await callBridgeTool($, BRIDGE_STATUS_TOOL, { token })),
    )
    if (reply.ok) {
      return reply.statusLine
    }
    return statusUnavailableLine(refusalReason(reply.message))
  } catch (error) {
    return statusUnavailableLine(plainCauseText(error))
  }
}

/**
 * Re-reads the dashboard pane's model and the progress band's reading, then redraws both with one
 * ui.render invalidation (P5-D6). The status tick, a ui.refresh request and every delivered report,
 * notice and activity run it, so a run event shows on the surfaces at once and not a tick later.
 */
async function redrawRunViews($: ModHookContext, signal: AbortSignal): Promise<void> {
  await refreshOpenPane($, signal)
  await refreshProgressBand((args) => runCommandInEngine($, MOD_REQUEST_COMMAND_NAME, args))
  if (!signal.aborted) {
    $.ui.invalidate("ui.render")
  }
}

/**
 * Pins one status refresh under the prompt, unless the session has ended while it was in flight:
 * the end clears the status, so a late line would stay pinned after the session. The open dashboard
 * pane and the progress band are re-read on the same tick, and the pane's spinner moves one frame.
 */
async function refreshStatus($: ModHookContext, signal: AbortSignal): Promise<void> {
  const line = await fetchStatusLine($)
  if (!signal.aborted) {
    $.ui.status(line)
  }
  advancePaneSpinner()
  await redrawRunViews($, signal)
}

/**
 * Starts the status refresh of the main chat: one refresh now and then one per period, with at most
 * one request in flight, until the session's unload aborts `signal`.
 */
function startStatusRefresh($: ModHookContext, signal: AbortSignal): void {
  let inFlight = false
  const tick = (): void => {
    if (signal.aborted || inFlight) {
      return
    }
    inFlight = true
    ignoreRejection(
      refreshStatus($, signal).finally(() => {
        inFlight = false
      }),
    )
  }
  const timer = $.clock.every(STATUS_REFRESH_MS, tick)
  // An already-aborted signal never fires its listener, so cancel the timer here instead.
  if (signal.aborted) {
    timer.cancel()
    return
  }
  signal.addEventListener("abort", () => timer.cancel(), { once: true })
  tick()
}

export { redrawRunViews, refreshStatus, startStatusRefresh }

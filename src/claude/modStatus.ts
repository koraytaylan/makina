/**
 * The Claude Code mod's status refresh: the status line pinned under the prompt while a run shows
 * (cleared otherwise), and the redraw of the dashboard pane and progress band that runs on the same
 * tick and after every delivered request.
 */

import { plainCauseText, refusalReason } from "../errorMessage.ts"
import { ignoreRejection } from "../noop.ts"
import { BRIDGE_STATUS_TOOL, statusUnavailableLine } from "./bridgeProtocol.ts"
import { parseHostStatusLine, parseToolPayload } from "./bridgeReplies.ts"
import { MOD_REQUEST_COMMAND_NAME } from "./commandCatalog.ts"
import { advancePaneSpinner, refreshOpenPane } from "./modPane.ts"
import { callBridgeTool, logDebug, readBridgeToken, runCommandInEngine } from "./modSupport.ts"
import type { ModHookContext } from "./modTypes.js"
import { refreshProgressBand } from "./progressBandHook.ts"

/** How often the mod asks the engine for the status line the prompt shows; a run's progress stays current at this pace. */
const STATUS_REFRESH_MS = 1000

/**
 * What the engine reports for the prompt: its line (undefined when there is no run to show), or the
 * unavailable text when the status could not be read.
 */
type StatusReading = { readonly line: string | undefined } | { readonly unavailable: string }

/**
 * The unavailable text the status refresh last wrote to the debug log, so an engine that stays
 * unreadable is logged once per cause rather than once per tick.
 */
interface StatusMemory {
  loggedUnavailable?: string
}

/**
 * Reads the engine's status. A reply that cannot be read or is refused is unavailable instead, so a
 * stale line is never shown as current.
 */
async function fetchStatus($: ModHookContext): Promise<StatusReading> {
  try {
    const token = await readBridgeToken($)
    const reply = parseHostStatusLine(
      parseToolPayload(await callBridgeTool($, BRIDGE_STATUS_TOOL, { token })),
    )
    if (!reply.ok) {
      return { unavailable: statusUnavailableLine(refusalReason(reply.message)) }
    }
    if ("unavailable" in reply) {
      return { unavailable: reply.unavailable }
    }
    return { line: reply.statusLine }
  } catch (error) {
    return { unavailable: statusUnavailableLine(plainCauseText(error)) }
  }
}

/**
 * Shows one reading under the prompt. No run clears the status, and so does an unavailable status:
 * its text goes to the debug log, once per cause, and is never pinned.
 */
function showStatus($: ModHookContext, reading: StatusReading, memory: StatusMemory): void {
  if ("line" in reading) {
    memory.loggedUnavailable = undefined
    $.ui.status(reading.line)
    return
  }
  $.ui.status(undefined)
  if (memory.loggedUnavailable !== reading.unavailable) {
    memory.loggedUnavailable = reading.unavailable
    logDebug($, reading.unavailable)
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
 * Shows one status refresh under the prompt, unless the session has ended while it was in flight:
 * the end clears the status, so a late line would stay pinned after the session. The open dashboard
 * pane and the progress band are re-read on the same tick, and the pane's spinner moves one frame.
 * `memory` is the refresh loop's, so an unavailable cause is logged once across its ticks.
 */
async function refreshStatus(
  $: ModHookContext,
  signal: AbortSignal,
  memory: StatusMemory = {},
): Promise<void> {
  const reading = await fetchStatus($)
  if (!signal.aborted) {
    showStatus($, reading, memory)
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
  const memory: StatusMemory = {}
  const tick = (): void => {
    if (signal.aborted || inFlight) {
      return
    }
    inFlight = true
    ignoreRejection(
      refreshStatus($, signal, memory).finally(() => {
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

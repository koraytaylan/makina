/**
 * What one request of the engine server does on Claude Code's surface, and the payload the mod
 * answers it with. A summary that arrives while a makina command runs is held and shown once the
 * command's own reply is written, so its lines follow that reply on the transcript. Every request
 * of a known kind is followed by one redraw of the dashboard pane and the progress band, and by the
 * pane opening itself when the band's reading gives a reason to: the server says when there is
 * something new to draw, by an event or by its own pace, so nothing here redraws on a timer.
 */

import { plainCauseText } from "../../core/src/errorMessage.ts"
import { excerpt } from "../../core/src/excerpt.ts"
import { reloadSafeRegistry } from "../../core/src/hostRegistry.ts"
import { ignoreRejection } from "../../core/src/noop.ts"
import { bandReadingFromView } from "./bandModel.ts"
import type { BridgeJson, HostRequest } from "./bridgeProtocol.ts"
import { type HostRequestPayload, isHostRequestPayload } from "./bridgeRequests.ts"
import { MOD_REQUEST_COMMAND_NAME } from "./commandCatalog.ts"
import { advancePaneSpinner, refreshOpenPane } from "./modPane.ts"
import { openPaneForWork } from "./modPaneOpen.ts"
import { paneHolder } from "./modPaneRead.ts"
import { askPlanningQuestions } from "./modQuestions.ts"
import { applyRoleRequest } from "./modRoles.ts"
import { summaryLines, summaryRows } from "./modSummary.ts"
import { logDebug, logTranscript, runCommandInEngine, toastText } from "./modSupport.ts"
import type { ModHookContext } from "./modTypes.js"
import { PANE_TITLE } from "./paneModel.ts"
import { progressBandHolder, refreshProgressBand } from "./progressBandHook.ts"
import { isRoleRequestPayload, type RoleRequestPayload } from "./roleWire.ts"

/**
 * Most characters of a reason the mod puts in an answer: a hook's drop reason, or why a request was
 * not applied. An answer's payload is bounded, and an over-long reason would make the server refuse it.
 */
const MAX_DROP_REASON_CHARACTERS = 512

/** Name of the handler the mod records on every answer, so the engine can attribute it. */
const MOD_HANDLER = "makina-mod"

/** Registry name of the makina command runs in progress and the summaries held until they return. */
const COMMAND_RUNS_REGISTRY_NAME = "claudeModCommandRuns"

/**
 * The makina command runs in progress in this session, and the transcript lines of each summary held
 * until the last of them returns, in arrival order.
 */
interface CommandRuns {
  running: number
  readonly held: (readonly string[])[]
}

/** The shared command-run state the command hooks and the delivery read. */
function commandRuns(): CommandRuns {
  return reloadSafeRegistry(
    COMMAND_RUNS_REGISTRY_NAME,
    (): CommandRuns => ({ running: 0, held: [] }),
  )
}

/**
 * Writes a summary on the transcript in as few printable, bounded rows as hold it. A system row
 * appended to the conversation is stored but never drawn live, so the summary goes to the
 * transcript, which is.
 */
function showSummary($: ModHookContext, lines: readonly string[]): void {
  for (const row of summaryRows(lines)) {
    logTranscript($, row)
  }
}

/**
 * Shows every held summary in arrival order, unless another command run started meanwhile, whose own
 * return shows them instead.
 */
function showHeldSummaries($: ModHookContext): void {
  const runs = commandRuns()
  if (runs.running > 0) {
    return
  }
  for (const lines of runs.held.splice(0)) {
    showSummary($, lines)
  }
}

/**
 * Runs one makina command's hook body, counted as in progress so a summary that arrives meanwhile is
 * held. When the last run returns, the held summaries are shown from a clock callback, which runs
 * after the hook has returned and its reply is written, so they follow that reply and do not precede
 * it. A clock that refuses the callback shows them at once, which is better than never.
 */
async function whileCommandRuns<T>($: ModHookContext, run: () => Promise<T>): Promise<T> {
  const runs = commandRuns()
  runs.running += 1
  try {
    return await run()
  } finally {
    runs.running -= 1
    if (runs.running === 0 && runs.held.length > 0) {
      try {
        $.clock.after(0, () => {
          showHeldSummaries($)
        })
      } catch (error) {
        logDebug(
          $,
          `the held summaries were shown before the command's reply: ${plainCauseText(error)}`,
        )
        showHeldSummaries($)
      }
    }
  }
}

/**
 * Shows a run's summary: a toast of its first line at once, and its lines on the transcript. While a
 * makina command runs, the lines are held and shown after the command's reply, and the request is
 * answered as held at once, so no delivery waits on a command.
 */
function deliverSummary($: ModHookContext, text: string): BridgeJson {
  const lines = summaryLines(text)
  $.ui.toast(toastText(lines[0] ?? ""))
  const runs = commandRuns()
  if (runs.running > 0) {
    runs.held.push(lines)
    return { handledBy: MOD_HANDLER, outcome: "held" }
  }
  showSummary($, lines)
  return { handledBy: MOD_HANDLER, outcome: "logged" }
}

/**
 * Delivers a request of a known kind on Claude's surface. A report is submitted as a prompt (a hook
 * drop is its own outcome, and is written to the transcript with its reason so it never vanishes
 * silently), a notice is a toast alone, an activity a debug line, and a summary is written on the
 * transcript with a toast; none of them starts a turn except a submitted report. A question set is
 * answered at once and asked detached: a person may take time to decide, and an answered request is
 * never applied again, so its dialogs are asked once. A ui.refresh has no effect of its own beyond
 * the redraw its caller runs.
 */
async function deliverKnownRequest(
  $: ModHookContext,
  payload: Exclude<HostRequestPayload, RoleRequestPayload>,
): Promise<BridgeJson> {
  if (payload.kind === "report") {
    const submitted = await $.prompt.submit({ text: payload.text })
    if ("drop" in submitted) {
      const reason = excerpt(submitted.drop, MAX_DROP_REASON_CHARACTERS)
      logTranscript($, `the report from ${PANE_TITLE} was not submitted: ${reason}`)
      return { handledBy: MOD_HANDLER, outcome: "dropped", reason }
    }
    return { handledBy: MOD_HANDLER, outcome: "submitted" }
  }
  if (payload.kind === "notice") {
    $.ui.toast(toastText(payload.text))
    return { handledBy: MOD_HANDLER, outcome: "shown" }
  }
  if (payload.kind === "activity") {
    logDebug($, payload.text)
    return { handledBy: MOD_HANDLER, outcome: "logged" }
  }
  if (payload.kind === "summary") {
    return deliverSummary($, payload.text)
  }
  if (payload.kind === "question") {
    ignoreRejection(askPlanningQuestions($, payload))
    return { handledBy: MOD_HANDLER, outcome: "asked" }
  }
  return { handledBy: MOD_HANDLER, outcome: "refresh-acknowledged" }
}

/**
 * Re-reads the dashboard pane's model and the progress band's reading, moves the pane's spinner one
 * frame, opens the pane when the reading gives a reason to, and redraws with one ui.render invalidation. A failure is a routine one, logged to
 * debug and contained: the request it follows has been applied, and must be answered as applied.
 */
async function syncBandReading($: ModHookContext): Promise<void> {
  const bandHolder = progressBandHolder()
  const paneState = paneHolder().state
  if (bandHolder.paneShown === true && typeof paneState === "object") {
    bandHolder.state = bandReadingFromView(paneState.now.view)
    return
  }
  await refreshProgressBand((args) => runCommandInEngine($, MOD_REQUEST_COMMAND_NAME, args))
}

async function redrawRunViews($: ModHookContext, signal: AbortSignal): Promise<void> {
  try {
    advancePaneSpinner()
    await refreshOpenPane($, signal)
    if (!signal.aborted) {
      await syncBandReading($)
    }
    if (!signal.aborted) {
      const opened = await openPaneForWork($)
      if (!opened) {
        $.ui.invalidate("ui.render")
      }
    }
  } catch (error) {
    logDebug($, `the dashboard pane and progress band were not redrawn: ${plainCauseText(error)}`)
  }
}

interface RedrawState {
  running: boolean
  pending: (() => Promise<void>) | undefined
}

const REDRAW_REGISTRY_NAME = "claudeModRedraw"

async function drainRedraws(state: RedrawState): Promise<void> {
  const next = state.pending
  if (next === undefined) {
    state.running = false
    return
  }
  state.pending = undefined
  try {
    await next()
  } catch (error) {
    state.running = false
    throw error
  }
  if (state.pending !== undefined) {
    return drainRedraws(state)
  }
  state.running = false
}

/** Coalesce pane and progress-band redraws asynchronously without blocking the attach stream. */
function scheduleRedraw($: ModHookContext, signal: AbortSignal): void {
  if (signal.aborted) {
    return
  }
  const state = reloadSafeRegistry(
    REDRAW_REGISTRY_NAME,
    (): RedrawState => ({ running: false, pending: undefined }),
  )
  state.pending = async () => {
    if (!signal.aborted) {
      await redrawRunViews($, signal)
    }
  }
  if (state.running) {
    return
  }
  state.running = true
  ignoreRejection(drainRedraws(state))
}

/** One request applied by its kind; see {@link applyRequest}, which contains its failure. */
async function applyByKind(
  $: ModHookContext,
  payload: BridgeJson,
  signal: AbortSignal,
): Promise<BridgeJson> {
  if (!isHostRequestPayload(payload)) {
    logTranscript(
      $,
      `an update from ${PANE_TITLE} was not recognized and was skipped; reload the plugin if this repeats`,
    )
    return { handledBy: MOD_HANDLER, outcome: "unrecognized" }
  }
  if (isRoleRequestPayload(payload)) {
    return { handledBy: MOD_HANDLER, ...(await applyRoleRequest($, payload, signal)) }
  }
  const outcome = await deliverKnownRequest($, payload)
  scheduleRedraw($, signal)
  return outcome
}

/**
 * Applies one request on Claude's surface, once, and resolves with the payload the engine is
 * answered with. A role request goes to its executor, whose answer that payload carries. A payload
 * of no known kind is answered as unrecognized, after a transcript line, and nothing is applied. A
 * request that could not be applied is answered as failed, with the cause written on the transcript:
 * it is never applied a second time, since a failure may have come after its effect, and the engine
 * is told and does not wait.
 */
async function applyRequest(
  $: ModHookContext,
  request: HostRequest,
  signal: AbortSignal,
): Promise<BridgeJson> {
  try {
    return await applyByKind($, request.payload, signal)
  } catch (error) {
    const reason = excerpt(plainCauseText(error), MAX_DROP_REASON_CHARACTERS)
    logTranscript($, `${PANE_TITLE} could not apply a request from the Makina engine: ${reason}`)
    return { handledBy: MOD_HANDLER, outcome: "failed", reason }
  }
}

export { applyRequest, MOD_HANDLER, redrawRunViews, scheduleRedraw, whileCommandRuns }

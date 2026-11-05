/**
 * The Claude Code mod's bridge loop: starts and restarts the loop that polls the engine, settles
 * the held poll at session end, wires the loop's ports, and delivers each queued request on Claude's
 * surface. A summary that arrives while a makina command runs is held and shown once the command's
 * own reply is written, so its lines follow that reply on the transcript.
 */

import { doublingBackoffMs } from "../backoff.ts"
import { plainCauseText } from "../errorMessage.ts"
import { excerpt } from "../excerpt.ts"
import { reloadSafeRegistry } from "../hostRegistry.ts"
import { ignoreRejection, noop } from "../noop.ts"
import {
  BRIDGE_POLL_TOOL,
  BRIDGE_REPLY_TOOL,
  BRIDGE_RETRY_BACKOFF_MS,
  type BridgeJson,
  type HostRequest,
} from "./bridgeProtocol.ts"
import { parseHostPollResult, parseToolPayload } from "./bridgeReplies.ts"
import { type HostRequestPayload, isHostRequestPayload } from "./bridgeRequests.ts"
import { runModLoop } from "./modLoop.ts"
import { type ModLoopPorts, newDeliveryState, REFUSED_CAUSES } from "./modLoopDelivery.ts"
import { askPlanningQuestions } from "./modQuestions.ts"
import { redrawRunViews } from "./modStatus.ts"
import {
  callBridgeTool,
  logDebug,
  logTranscript,
  readBridgeToken,
  sleepFor,
  toastText,
} from "./modSupport.ts"
import type { ModHookContext } from "./modTypes.js"
import { PANE_TITLE } from "./paneModel.ts"

/** Transcript text of a loop that another poll superseded; the mod restarts it under a new id. */
const SUPERSEDED_LOOP_TEXT =
  "the connection to Claude Code was taken over by a newer one and is reconnecting"

/** Radix of the random loop id, and the offset that drops the leading "0." of the random fraction. */
const LOOP_ID_RADIX = 36
const LOOP_ID_RANDOM_OFFSET = 2

/**
 * Most characters of a hook's drop reason the mod keeps. The reason rides back to the engine in a
 * host_reply, whose payload is bounded, and an over-long reason would make that reply refused.
 */
const MAX_DROP_REASON_CHARACTERS = 512

/** Name of the handler the mod records on every applied request, so the engine can attribute its ack. */
const MOD_HANDLER = "makina-mod"

/** Registry name of the delivery state the bridge loops share, so a restarted loop keeps its acks. */
const DELIVERY_REGISTRY_NAME = "claudeModDelivery"

/** Registry name of the makina command runs in progress and the summaries held until they return. */
const COMMAND_RUNS_REGISTRY_NAME = "claudeModCommandRuns"

/**
 * Most transcript lines one summary shows: the summary payload is bounded in bytes, not lines, so a
 * summary of many short lines shows its first ones and counts the rest on its last line.
 */
const MAX_SUMMARY_LINES = 200

/**
 * The makina command runs in progress in this session, and the transcript lines of each summary held
 * until the last of them returns, in arrival order.
 */
interface CommandRuns {
  running: number
  readonly held: (readonly string[])[]
}

/** The shared command-run state the command hooks and the bridge loop read. */
function commandRuns(): CommandRuns {
  return reloadSafeRegistry(
    COMMAND_RUNS_REGISTRY_NAME,
    (): CommandRuns => ({ running: 0, held: [] }),
  )
}

/**
 * Runs one makina command's hook body, counted as in progress so a summary that arrives meanwhile is
 * held. When the last run returns, the held summaries are shown from a clock callback, which runs
 * after the hook has returned and its reply is written, so they follow that reply rather than precede
 * it. A clock that refuses the callback shows them at once rather than never.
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
 * Starts one bridge loop; a failure that escapes the loop is shown to the person. The dedupe state
 * is registry-held, so a loop that succeeds an aborted one never re-applies its unacked effects.
 * A poll from another caller can supersede this loop while the session lives; the loop then restarts
 * under a new id after a doubling delay per consecutive supersede, so two live loops cannot
 * supersede each other in a hot loop, and a foreign poll never leaves the session without its bridge.
 * `supersedes` counts the consecutive supersedes this restart chain has absorbed; a loop that
 * completed a poll of its own was healthy, so its supersede starts the chain over at the base delay.
 */
function startLoop($: ModHookContext, signal: AbortSignal, supersedes = 0): void {
  const delivery = reloadSafeRegistry(DELIVERY_REGISTRY_NAME, newDeliveryState)
  const health: { polled: boolean } = { polled: false }
  const ports = bridgePorts(
    $,
    () => {
      health.polled = true
    },
    signal,
  )
  runModLoop({ loopId: newLoopId(), ports, signal, delivery }).then(
    (exit) => {
      if (exit === "superseded" && !signal.aborted) {
        // A healthy restart counts as the first supersede of a fresh chain.
        let attempt = supersedes + 1
        if (health.polled) {
          attempt = 1
        }
        // A chain of supersedes writes its line once, as a run of identical lines; a fresh chain writes it again.
        if (attempt === 1) {
          logTranscript($, SUPERSEDED_LOOP_TEXT)
        }
        const delay = doublingBackoffMs(BRIDGE_RETRY_BACKOFF_MS, attempt)
        sleepFor($, delay, signal).then(() => {
          if (!signal.aborted) {
            startLoop($, signal, attempt)
          }
        })
      }
    },
    (error: unknown) => {
      logTranscript(
        $,
        `lost the connection to Claude Code and stopped: ${plainCauseText(error)}; reload the plugin to reconnect`,
      )
    },
  )
}

/**
 * Sends a zero-wait host_poll under a new loop id at session end. The settle is best-effort: it
 * does not reach the server once the session has ended, so the close still waits out the held
 * poll (docs/claude-code-port.md, Known gaps). A failure, or a refusal the engine answers, is
 * reported on the transcript, since no caller awaits the settle.
 */
async function settleHeldPoll($: ModHookContext, signal: AbortSignal): Promise<void> {
  let failure: string | undefined
  try {
    const token = await readBridgeToken($)
    const reply = parseHostPollResult(
      parseToolPayload(
        await bridgePorts($, noop, signal).poll({ waitMs: 0, loopId: newLoopId(), token }),
      ),
    )
    if (!reply.ok) {
      failure = REFUSED_CAUSES[reply.reason]
    }
  } catch (error) {
    failure = plainCauseText(error)
  }
  if (failure !== undefined) {
    logTranscript(
      $,
      `could not close the connection to Claude Code as the session closed: ${failure}`,
    )
  }
}

/** Identity of one loop: a clock stamp plus a random suffix, unique per session.start. */
function newLoopId(): string {
  return `${Date.now().toString(LOOP_ID_RADIX)}-${Math.random()
    .toString(LOOP_ID_RADIX)
    .slice(LOOP_ID_RANDOM_OFFSET)}`
}

/** Wires the loop to the plugin's MCP server, the credential file, the clock, the surfaces and the transcript. */
function bridgePorts(
  $: ModHookContext,
  pollCompleted: () => void,
  signal: AbortSignal,
): ModLoopPorts {
  return {
    poll: (args) => callBridgeTool($, BRIDGE_POLL_TOOL, { ...args }),
    reply: (args) => callBridgeTool($, BRIDGE_REPLY_TOOL, { ...args }),
    apply: (request) => applyRequest($, request, signal),
    pollCompleted,
    sleep: (ms, sleepSignal) => sleepFor($, ms, sleepSignal),
    readToken: () => readBridgeToken($),
    report: (message) => {
      logTranscript($, message)
    },
  }
}

/**
 * Delivers one queued request on Claude's surface and resolves the payload the engine acks. Every
 * request of a known kind then re-reads and redraws the run views, so a ui.refresh (and any run
 * event) shows at once. A payload of no known kind is acknowledged as unrecognized, after a
 * transcript line, so the queue is not wedged and nothing is applied, and nothing is redrawn.
 */
async function applyRequest(
  $: ModHookContext,
  request: HostRequest,
  signal: AbortSignal,
): Promise<BridgeJson> {
  const { payload } = request
  if (!isHostRequestPayload(payload)) {
    logTranscript(
      $,
      `an update from ${PANE_TITLE} was not recognized and was skipped; reload the plugin if this repeats`,
    )
    return { handledBy: MOD_HANDLER, outcome: "unrecognized" }
  }
  const outcome = await deliverKnownRequest($, payload)
  await redrawAfterDelivery($, signal)
  return outcome
}

/**
 * Redraws the run views once a request's effect has landed. A failure here is a routine one, logged
 * to debug and contained: an apply that threw would be recorded as unapplied and redelivered, which
 * resubmits a prompt that was already submitted.
 */
async function redrawAfterDelivery($: ModHookContext, signal: AbortSignal): Promise<void> {
  try {
    await redrawRunViews($, signal)
  } catch (error) {
    logDebug($, `the dashboard pane and progress band were not redrawn: ${plainCauseText(error)}`)
  }
}

/**
 * The transcript lines of a summary: its nonblank lines in order, at most MAX_SUMMARY_LINES, the last
 * of them then counting the lines left out.
 */
function summaryLines(text: string): string[] {
  const lines = text.split("\n").filter((line) => line.trim() !== "")
  if (lines.length <= MAX_SUMMARY_LINES) {
    return lines
  }
  const shown = lines.slice(0, MAX_SUMMARY_LINES - 1)
  return [...shown, `...and ${lines.length - shown.length} more lines of the summary`]
}

/**
 * Writes a summary's lines on the transcript, one printable, bounded line each, in order. A system row
 * appended to the conversation is stored but never drawn live, so the summary goes to the transcript,
 * which is.
 */
function showSummary($: ModHookContext, lines: readonly string[]): void {
  for (const line of lines) {
    logTranscript($, line)
  }
}

/**
 * Shows a run's summary: a toast of its first line at once, and its lines on the transcript. While a
 * makina command runs, the lines are held and shown after the command's reply, and the request is
 * acknowledged as held at once, so the loop never waits on a command.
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
 * acknowledged at once and asked detached: the loop's applied-and-acked state never applies a
 * redelivered id again, so its dialogs are asked once. A ui.refresh has no effect of its own beyond
 * the redraw its caller runs.
 */
async function deliverKnownRequest(
  $: ModHookContext,
  payload: HostRequestPayload,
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
    // Detached: a person may take time to decide, and the request is acknowledged meanwhile.
    ignoreRejection(askPlanningQuestions($, payload))
    return { handledBy: MOD_HANDLER, outcome: "asked" }
  }
  return { handledBy: MOD_HANDLER, outcome: "refresh-acknowledged" }
}

export {
  applyRequest,
  COMMAND_RUNS_REGISTRY_NAME,
  MAX_DROP_REASON_CHARACTERS,
  MAX_SUMMARY_LINES,
  MOD_HANDLER,
  SUPERSEDED_LOOP_TEXT,
  settleHeldPoll,
  startLoop,
  whileCommandRuns,
}

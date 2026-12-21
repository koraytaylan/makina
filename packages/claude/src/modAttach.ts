/**
 * The mod's end of the engine server's request stream. The server pushes each request the moment it
 * is queued, through one attach process the mod starts for the main chat and reads for the
 * session's life, so the mod asks for nothing and waits on no timer. Each pushed line is delivered
 * in the order it came (modAnswers.ts), and a stream that ends is attached again a bounded number
 * of times.
 */

import { doublingBackoffMs } from "../../core/src/backoff.ts"
import { PRODUCT_NAME } from "../../core/src/commandText.ts"
import { asRefusal, shownCause } from "../../core/src/errorMessage.ts"
import { excerpt } from "../../core/src/excerpt.ts"
import { reloadSafeRegistry } from "../../core/src/hostRegistry.ts"
import { ignoreRejection } from "../../core/src/noop.ts"
import { REPEAT, repeatSequentially } from "../../core/src/sequential.ts"
import {
  ATTACH_SUPERSEDED_EXIT,
  ATTACHED_LINE,
  BRIDGE_RETRY_BACKOFF_MS,
  MAX_PAYLOAD_BYTES,
} from "./bridgeProtocol.ts"
import { parsePushedRequest } from "./bridgeReplies.ts"
import { bindDeliveryRecord, type DeliveryTarget, deliver } from "./modAnswers.ts"
import {
  type AttachScheduler,
  createAttachScheduler,
  laneForRequest,
} from "./modAttachScheduler.ts"
import { scheduleRedraw } from "./modDelivery.ts"
import { postFirstFacts } from "./modFacts.ts"
import { markEngineLost } from "./modPaneRead.ts"
import type { ModProcessResult } from "./modServiceTypes.js"
import {
  engineAccess,
  forgetEngineAddress,
  logDebug,
  logTranscript,
  sleepFor,
} from "./modSupport.ts"
import type { ModHookContext } from "./modTypes.js"

/** One attach of the mod: whose requests it delivers, and whether its stream came up. */
interface AttachSession extends DeliveryTarget {
  attached: boolean
}

/** The attach entry, under the plugin's root. */
const ATTACH_ENTRY = "packages/claude/src/attach.ts"

/** Attaches in a row that never came up before the mod stops attaching and says so. */
const ATTACH_ATTEMPTS = 5

/** Most characters of attach stderr buffered and surfaced as disconnect cause. */
const MAX_ATTACH_STDERR_CHARACTERS = 512

const PUSHED_ENVELOPE_CHARACTERS = 256

/** Most characters of one pushed line: a request's payload at its bound, and its envelope. */
const MAX_PUSHED_LINE_CHARACTERS = MAX_PAYLOAD_BYTES + PUSHED_ENVELOPE_CHARACTERS

/**
 * The whole lines `piece` completes, with what came before it; the rest waits in `pending`.
 * @throws {Error} A refusal, when a line is longer than a request can be.
 */
function pushedLines(pending: { text: string }, piece: string): string[] {
  const lines = `${pending.text}${piece}`.split("\n")
  pending.text = lines.pop() ?? ""
  if ([pending.text, ...lines].some((line) => line.length > MAX_PUSHED_LINE_CHARACTERS)) {
    throw new Error(
      asRefusal(
        `the engine server sent a line longer than ${MAX_PUSHED_LINE_CHARACTERS} characters`,
      ),
    )
  }
  return lines.filter((line) => line !== "")
}

/**
 * Takes one line of the attach process: its first says the stream is up, which schedules facts post
 * and run-view redraw asynchronously without stalling subsequent stream frames; pushed request lines
 * are scheduled through the bounded lane dispatcher.
 */
function enqueueLine(
  $: ModHookContext,
  session: AttachSession,
  scheduler: AttachScheduler,
  line: string,
): void {
  if (line === ATTACHED_LINE) {
    session.attached = true
    ignoreRejection(
      postFirstFacts($).finally(() => {
        scheduleRedraw($, session.signal)
      }),
    )
    return
  }
  const request = parsePushedRequest(line)
  scheduler.enqueue(laneForRequest(request), () => deliver($, session, request))
}

/**
 * Runs one attach process to its end, draining in-flight lane deliveries, and resolves with how
 * it ended plus bounded stderr.
 */
async function readAttach(
  $: ModHookContext,
  session: AttachSession,
): Promise<{ readonly result: ModProcessResult; readonly stderr: string }> {
  const { access, signal } = session
  const attachStop = new AbortController()
  const attachSignal = AbortSignal.any([signal, attachStop.signal])
  const scopedSession: AttachSession = { ...session, signal: attachSignal }
  const stream = $.process.spawn({
    argv: ["bun", `${$.plugin.root}/${ATTACH_ENTRY}`, access.socket],
    input: `${access.token}\n`,
  })
  const leave = (): void => ignoreRejection(stream.return({ code: null, signal: null }))
  const scheduler = createAttachScheduler()
  const pending = { text: "" }
  let stderr = ""
  signal.addEventListener("abort", leave, { once: true })
  try {
    const result = await repeatSequentially<ModProcessResult>(async () => {
      const step = await Promise.race([stream.next(), scheduler.failure])
      if (step.done) {
        return step.value
      }
      if (step.value.stream === "stdout") {
        for (const line of pushedLines(pending, step.value.text)) {
          enqueueLine($, scopedSession, scheduler, line)
        }
      } else {
        logDebug($, `the attach process said: ${step.value.text}`)
        stderr = excerpt(`${stderr}${step.value.text}`.trim(), MAX_ATTACH_STDERR_CHARACTERS)
      }
      return REPEAT
    })
    attachStop.abort()
    await scheduler.drain()
    return { result, stderr }
  } catch (error) {
    attachStop.abort()
    leave()
    throw error
  } finally {
    session.attached = scopedSession.attached
    signal.removeEventListener("abort", leave)
  }
}

/**
 * Attaches to this session's engine server once and reads its stream to the end.
 * @returns Whether the stream came up, and whether a newer attach took its place.
 */
async function attachOnce(
  $: ModHookContext,
  signal: AbortSignal,
): Promise<{ readonly attached: boolean; readonly superseded: boolean; readonly cause: string }> {
  const session: AttachSession = { access: await engineAccess($), signal, attached: false }
  bindDeliveryRecord(session.access.socket)
  let cause = "the engine server closed the connection"
  let superseded = false
  try {
    const { result: ended, stderr } = await readAttach($, session)
    superseded = ended.code === ATTACH_SUPERSEDED_EXIT
    if (!superseded && ended.code !== 0 && ended.code !== null && stderr !== "") {
      cause = stderr
    }
  } catch (error) {
    cause = shownCause(error)
  }
  if (!(superseded || signal.aborted)) {
    forgetEngineAddress()
  }
  return { attached: session.attached, superseded, cause }
}

/**
 * Keeps the mod attached while the session lives: when a stream ends, it attaches again after a
 * delay that doubles with each attach in a row that never came up. A stream a newer attach replaced
 * is not attached again. At the ATTACH_ATTEMPTS-th such attach it stops and says so once; the next
 * makina command starts it again, so nothing here runs on for a server that is gone.
 */
async function stayAttached($: ModHookContext, signal: AbortSignal): Promise<void> {
  let failures = 0
  await repeatSequentially<true>(async () => {
    const ended = await attachOnce($, signal).catch((error: unknown) => ({
      attached: false,
      superseded: false,
      cause: shownCause(error),
    }))
    if (ended.superseded || signal.aborted) {
      return true
    }
    failures += 1
    if (ended.attached) {
      failures = 0
    }
    if (failures === ATTACH_ATTEMPTS) {
      markEngineLost(ended.cause)
      $.ui.invalidate("ui.render")
      logTranscript(
        $,
        `lost the connection to the ${PRODUCT_NAME} engine: ${ended.cause}; the next ${PRODUCT_NAME} command reconnects`,
      )
      return true
    }
    await sleepFor($, doublingBackoffMs(BRIDGE_RETRY_BACKOFF_MS, Math.max(failures, 1)), signal)
    if (signal.aborted) {
      return true
    }
    return REPEAT
  })
}

/** One mod instance's attachment: whether it is attached, or attaching, now. */
interface Attachment {
  running: boolean
}

const MAIN_ATTACHMENT_REGISTRY_NAME = "claudeModMainAttachment"

interface MainAttachmentBinding {
  current: { readonly attachment: Attachment; readonly signal: AbortSignal } | undefined
}

function mainAttachmentHolder(): MainAttachmentBinding {
  return reloadSafeRegistry(
    MAIN_ATTACHMENT_REGISTRY_NAME,
    (): MainAttachmentBinding => ({ current: undefined }),
  )
}

/** Registers the active main session's attachment handle for mod pane actions. */
function bindMainAttachment(attachment: Attachment, signal: AbortSignal): void {
  mainAttachmentHolder().current = { attachment, signal }
}

/**
 * Attaches this mod instance to its engine server unless it is attached, or attaching, already. The
 * main chat calls it at its start and after each makina command, so an attachment that was given up
 * comes back with the next command and never by a timer.
 */
function ensureAttached($: ModHookContext, attachment: Attachment, signal: AbortSignal): void {
  if (attachment.running || signal.aborted) {
    return
  }
  attachment.running = true
  ignoreRejection(
    stayAttached($, signal)
      .catch((error: unknown) => {
        logDebug($, `the attachment to the engine ended: ${shownCause(error)}`)
      })
      .finally(() => {
        attachment.running = false
      }),
  )
}

/** Re-attaches the bound main session if an earlier attach gave up before a pane action. */
function ensureMainAttached($: ModHookContext): void {
  const bound = mainAttachmentHolder().current
  if (bound !== undefined) {
    ensureAttached($, bound.attachment, bound.signal)
  }
}

export type { Attachment }
export { ATTACH_ATTEMPTS, bindMainAttachment, ensureAttached, ensureMainAttached }

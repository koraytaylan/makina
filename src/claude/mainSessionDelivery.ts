/**
 * How the engine routes what the core sends the main session to the mod. A framed final report is
 * shown as a summary and starts no model turn; any other prompt is still submitted as a prompt.
 * A role milestone only records a run event and redraws the run views, and a notice records a run
 * event and is shown. The frame is read from the text the core sent, so the core contract and the
 * wire stay as they are.
 */

import { excerpt } from "../excerpt.ts"
import { framedKind, OUTCOME_METADATA_KEY, unframed } from "../sessionActivity.ts"
import { encodedByteLength } from "./bridgeGuards.ts"
import { MAX_PAYLOAD_BYTES } from "./bridgeProtocol.ts"
import type { HostRequestPayload } from "./bridgeRequests.ts"
import { recordRunEvent } from "./runEvents.ts"

/** Queues one payload for the mod; `label` names it in a refusal. */
type PublishToMod = (payload: HostRequestPayload, label: string) => void

/** The payload kinds whose text the engine fits to the bridge bound. */
type TextPayloadKind = "report" | "notice" | "summary"

/**
 * Shortens text the mod will show or submit until its payload of `kind` fits the bridge bound. Over-limit
 * text keeps its head and tail around an omission marker; the limit shrinks by the encoded-to-characters
 * ratio, since JSON escaping can make the payload larger than its character count.
 */
function fitPayloadText(kind: TextPayloadKind, text: string): string {
  let limit = text.length
  let fitted = text
  let bytes = encodedByteLength({ kind, text: fitted })
  while (bytes > MAX_PAYLOAD_BYTES) {
    limit = Math.min(limit - 1, Math.floor((limit * MAX_PAYLOAD_BYTES) / bytes))
    fitted = excerpt(text, limit)
    bytes = encodedByteLength({ kind, text: fitted })
  }
  return fitted
}

/**
 * Routes one prompt to the main session: a framed final report becomes a summary of its body, and
 * the mod shows it without a model turn; any other prompt is submitted, starting a turn when the
 * chat is idle and queueing otherwise.
 */
function deliverMainPrompt(text: string, publish: PublishToMod): void {
  if (framedKind(text) === "report") {
    publish(
      { kind: "summary", text: fitPayloadText("summary", unframed(text)) },
      "the final report",
    )
    return
  }
  publish({ kind: "report", text: fitPayloadText("report", text) }, "the main session prompt")
}

/**
 * Routes one model-silent message. Its readable text (the description, or the unframed text) is
 * recorded as a run event; an outcome notice is then shown as a summary, a role milestone only
 * redraws the run views, which the producer coalesces, and anything else is shown as a notice.
 */
function deliverNotice(
  input: {
    readonly text: string
    readonly description?: string
    readonly metadata?: Readonly<Record<string, unknown>>
  },
  publish: PublishToMod,
): void {
  const shown = input.description ?? unframed(input.text)
  recordRunEvent(shown)
  if (input.metadata?.[OUTCOME_METADATA_KEY] === true) {
    publish({ kind: "summary", text: fitPayloadText("summary", shown) }, "the outcome")
    return
  }
  if (framedKind(input.text) === "activity") {
    publish({ kind: "ui.refresh" }, "the run view refresh")
    return
  }
  publish({ kind: "notice", text: fitPayloadText("notice", shown) }, "the notice")
}

export type { PublishToMod }
export { deliverMainPrompt, deliverNotice }

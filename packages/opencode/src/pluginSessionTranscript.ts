import { journalSessionRecord } from "@makina/core/journal.ts"
import { isPlainRecord } from "@makina/core/record.ts"
import type { SessionInfo, TranscriptMessage, TurnOutcome } from "@makina/core/sessionShapes.ts"
import { sha256Hex } from "@makina/core/sha256.ts"
import type { TokenTotals } from "@makina/core/tokenUsage.ts"

/** The turn outcomes a host idle row may report; any other outcome is not a turn result. */
const TURN_OUTCOMES: readonly TurnOutcome[] = ["succeeded", "failed", "interrupted"]

/** The host-neutral facts of an OpenCode session record: its bound directory and model reference. */
function sessionInfoOf(sessionId: string, record: unknown): SessionInfo {
  const info: Record<string, unknown> = {}
  if (typeof record === "object" && record !== null) {
    Object.assign(info, record)
  }
  return {
    id: sessionId,
    directory: locationDirectory(info.location) ?? locationDirectory(info.directory),
    model: modelReferenceOf(info.model),
  }
}

/** The directory of an OpenCode session location, in its struct or legacy bare-string form. */
function locationDirectory(location: unknown): string | undefined {
  if (typeof location === "string") {
    return location
  }
  if (typeof location !== "object" || location === null) {
    return undefined
  }
  const { directory } = location as { directory?: unknown }
  if (typeof directory !== "string") {
    return undefined
  }
  return directory
}

/** An OpenCode model record as its `provider/model[#variant]` reference, or undefined when malformed. */
function modelReferenceOf(model: unknown): string | undefined {
  if (typeof model !== "object" || model === null) {
    return undefined
  }
  const { providerID, id, variant } = model as Record<string, unknown>
  if (typeof providerID !== "string" || typeof id !== "string") {
    return undefined
  }
  if (variant !== undefined && typeof variant !== "string") {
    return undefined
  }
  let suffix = ""
  if (variant) {
    suffix = `#${variant}`
  }
  return `${providerID}/${id}${suffix}`
}

/**
 * Records OpenCode's own rows of a role session, tool calls and results among them, which the rows core reads
 * leave out.
 */
function journalNativeRows(sessionId: string, messages: unknown): void {
  if (!Array.isArray(messages)) {
    return
  }
  for (const raw of messages) {
    if (isPlainRecord(raw) && typeof raw.id === "string") {
      journalSessionRecord(sessionId, raw.id, raw)
    }
  }
}

/** The OpenCode message rows core's turn readers consume, in order; unrecognised rows are dropped. */
function transcriptOf(messages: unknown): readonly TranscriptMessage[] {
  if (!Array.isArray(messages)) {
    return []
  }
  const transcript: TranscriptMessage[] = []
  for (const raw of messages) {
    const message = transcriptMessageOf(raw)
    if (message) {
      transcript.push(message)
    }
  }
  return transcript
}

function transcriptMessageOf(raw: unknown): TranscriptMessage | undefined {
  if (!isPlainRecord(raw) || typeof raw.id !== "string") {
    return undefined
  }
  const { id, type } = raw
  if (type === "user") {
    return { type, id, text: messageTextOf(raw) }
  }
  if (type === "assistant") {
    return assistantMessageOf(raw, id)
  }
  if (type === "shell") {
    return { type: "activity", id, activity: sha256Hex(JSON.stringify([raw.status, raw.output])) }
  }
  if (type === "compaction") {
    return compactionMessageOf(raw, id)
  }
  if (type === "idle") {
    return idleMessageOf(raw, id)
  }
  return undefined
}

/** Keep changes to in-flight tool calls observable without copying their input or output into replies. */
function toolActivity(content: unknown): string | undefined {
  if (!Array.isArray(content)) {
    return
  }
  const tools: unknown[] = []
  for (const part of content) {
    if (isPlainRecord(part) && part.type === "tool" && isPlainRecord(part.state)) {
      tools.push([part.id, part.state])
    }
  }
  if (tools.length > 0) {
    return sha256Hex(JSON.stringify(tools))
  }
}

function assistantMessageOf(raw: Record<string, unknown>, id: string): TranscriptMessage {
  return {
    type: "assistant",
    id,
    text: messageTextOf(raw),
    activity: toolActivity(raw.content),
    finish: stringOrUndefined(raw.finish),
    error: raw.error || undefined,
    tokens: tokenTotalsOf(raw.tokens),
  }
}

function compactionMessageOf(raw: Record<string, unknown>, id: string): TranscriptMessage {
  let choice2: "running" | "completed"
  if (raw.status === "completed") {
    choice2 = "completed"
  } else {
    choice2 = "running"
  }
  return {
    type: "compaction",
    id,
    status: choice2,
    tokens: tokenTotalsOf(raw.tokens),
  }
}

/** An idle row is a turn result only when it names one of the turn outcomes. */
function idleMessageOf(raw: Record<string, unknown>, id: string): TranscriptMessage | undefined {
  const outcome = TURN_OUTCOMES.find((candidate) => candidate === raw.outcome)
  if (outcome === undefined) {
    return undefined
  }
  return { type: "idle", id, outcome, error: raw.error || undefined }
}

function stringOrUndefined(value: unknown): string | undefined {
  if (typeof value === "string") {
    return value
  }
  return undefined
}

/** A message's text: its `text` field, else its text parts joined by newlines. */
function messageTextOf(raw: Record<string, unknown>): string {
  if (typeof raw.text === "string") {
    return raw.text
  }
  const texts: string[] = []
  if (Array.isArray(raw.content)) {
    for (const part of raw.content) {
      if (isPlainRecord(part) && part.type === "text" && typeof part.text === "string") {
        texts.push(part.text)
      }
    }
  }
  return texts.join("\n")
}

/** A message's OpenCode token usage as host-neutral totals, or undefined when it reports none. */
function tokenTotalsOf(usage: unknown): TokenTotals | undefined {
  if (!isPlainRecord(usage)) {
    return undefined
  }
  return {
    input: counter(usage.input),
    output: counter(usage.output),
    reasoning: counter(usage.reasoning),
    cacheRead: cacheCounter(usage.cache, "read"),
    cacheWrite: cacheCounter(usage.cache, "write"),
  }
}

function cacheCounter(cache: unknown, key: "read" | "write"): number {
  if (!isPlainRecord(cache)) {
    return 0
  }
  return counter(cache[key])
}

/** A usage counter the host reported: only a finite non-negative number counts, rounded to whole tokens. */
function counter(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    return 0
  }
  return Math.round(value)
}

export { journalNativeRows, sessionInfoOf, transcriptOf }

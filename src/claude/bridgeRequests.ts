/**
 * Payload kinds of the host requests the main-session producer queues for the mod, and their pure
 * guard. The engine's producer and the mod both import it, so it imports only pure modules: the wire
 * module, the record guards and the planning question bounds.
 */

import {
  characterCount,
  MAX_DECISION_HEADER_CHARACTERS,
  MAX_DECISION_OPTION_CHARACTERS,
  MAX_DECISION_OPTIONS,
  MAX_DECISION_QUESTION_CHARACTERS,
  MAX_PLANNING_DECISIONS,
  MIN_DECISION_OPTIONS,
  type PlanningQuestion,
} from "../planningQuestion.ts"
import { isNonNegativeSafeInteger, isPlainJsonObject } from "../record.ts"
import { isBridgeJson } from "./bridgeGuards.ts"
import type { BridgeJson } from "./bridgeProtocol.ts"

/** Fields of a ui.refresh payload: its kind alone. */
const KIND_ONLY_FIELDS = 1
/** Fields of a text payload: its kind and its text. */
const KIND_AND_TEXT_FIELDS = 2
/** The fields of a question payload. */
const QUESTION_PAYLOAD_KEYS = ["id", "kind", "questions"] as const
/** The fields of one question. */
const QUESTION_KEYS = ["header", "options", "question", "recommended"] as const

/** The id of a planning question set: the engine's random UUID, in its lowercase form. */
const PLAN_QUESTION_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u

/** The mod request answering a question set: `plan-answer <id> <JSON array of answer strings>`. */
const PLAN_ANSWER_REQUEST = "plan-answer"
/** The mod request dismissing a question set: `plan-cancel <id>`. */
const PLAN_CANCEL_REQUEST = "plan-cancel"

/** A main-session prompt that is not a framed final report, which the mod submits as a prompt. */
interface ReportRequestPayload {
  readonly kind: "report"
  readonly text: string
}

/** A command notice the mod shows as a toast; it starts no model turn. */
interface NoticeRequestPayload {
  readonly kind: "notice"
  readonly text: string
}

/** A progress milestone the mod writes to the debug log; no engine path queues it any more, and the mod still accepts it. */
interface ActivityRequestPayload {
  readonly kind: "activity"
  readonly text: string
}

/** A run's final report the mod appends to the conversation as a summary; it starts no model turn. */
interface SummaryRequestPayload {
  readonly kind: "summary"
  readonly text: string
}

/**
 * The decisions host-driven planning asks the person, in order. The mod answers through the
 * `plan-answer` mod request, or dismisses them through `plan-cancel`, naming the id.
 */
interface QuestionRequestPayload {
  readonly kind: "question"
  readonly id: string
  readonly questions: readonly PlanningQuestion[]
}

/** A request to redraw the host's status surfaces; the producer coalesces it while one is unacked. */
interface UiRefreshRequestPayload {
  readonly kind: "ui.refresh"
}

/** Payload of one queued host request, discriminated by its kind. */
type HostRequestPayload =
  | ReportRequestPayload
  | NoticeRequestPayload
  | ActivityRequestPayload
  | SummaryRequestPayload
  | QuestionRequestPayload
  | UiRefreshRequestPayload

/** Whether a record has exactly the given keys, so a misspelled or extra field is refused. */
function hasExactKeys(record: Record<string, unknown>, keys: readonly string[]): boolean {
  const own = Object.keys(record)
  return own.length === keys.length && keys.every((key) => Object.hasOwn(record, key))
}

/** Whether a value is a nonblank string of at most `limit` code points. */
function isBoundedText(value: unknown, limit: number): value is string {
  return typeof value === "string" && value.trim() !== "" && characterCount(value) <= limit
}

/** Whether a value is one planning question within the bounds discovery's proposal is held to. */
function isPlanningQuestion(value: unknown): value is PlanningQuestion {
  if (!(isPlainJsonObject(value) && hasExactKeys(value, QUESTION_KEYS))) {
    return false
  }
  const { options, recommended } = value
  return (
    isBoundedText(value.question, MAX_DECISION_QUESTION_CHARACTERS) &&
    isBoundedText(value.header, MAX_DECISION_HEADER_CHARACTERS) &&
    Array.isArray(options) &&
    options.length >= MIN_DECISION_OPTIONS &&
    options.length <= MAX_DECISION_OPTIONS &&
    options.every((option: unknown) => isBoundedText(option, MAX_DECISION_OPTION_CHARACTERS)) &&
    isNonNegativeSafeInteger(recommended) &&
    recommended < options.length
  )
}

/** Whether a record is a question payload: exactly its fields, a question set id and one to the most questions. */
function isQuestionPayload(record: Record<string, unknown>): boolean {
  const { id, questions } = record
  return (
    hasExactKeys(record, QUESTION_PAYLOAD_KEYS) &&
    typeof id === "string" &&
    PLAN_QUESTION_ID_PATTERN.test(id) &&
    Array.isArray(questions) &&
    questions.length > 0 &&
    questions.length <= MAX_PLANNING_DECISIONS &&
    questions.every(isPlanningQuestion)
  )
}

/**
 * Whether a value is a host request payload: one of the known kinds with exactly its own fields, and
 * JSON that crosses the bridge. The mod checks each delivered payload with it before acting on the kind.
 */
function isHostRequestPayload(value: unknown): value is HostRequestPayload & BridgeJson {
  if (!(isPlainJsonObject(value) && isBridgeJson(value))) {
    return false
  }
  const fieldCount = Object.keys(value).length
  if (value.kind === "ui.refresh") {
    return fieldCount === KIND_ONLY_FIELDS
  }
  if (value.kind === "question") {
    return isQuestionPayload(value)
  }
  const textKind =
    value.kind === "report" ||
    value.kind === "notice" ||
    value.kind === "activity" ||
    value.kind === "summary"
  return textKind && fieldCount === KIND_AND_TEXT_FIELDS && typeof value.text === "string"
}

export type { HostRequestPayload, QuestionRequestPayload }
export { isHostRequestPayload, PLAN_ANSWER_REQUEST, PLAN_CANCEL_REQUEST, PLAN_QUESTION_ID_PATTERN }

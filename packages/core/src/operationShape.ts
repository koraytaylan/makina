/**
 * What the card of an operation holds beside the fields every work card has, and its fail-closed
 * validator. An operation is any long work outside a run that a person must be able to see: its
 * card says what it is doing, who is at work, how to stop it, and, once it ended without doing what
 * it was asked, why, until the same work starts again.
 */
import { type CardAgent, isCardAgents } from "./cardAgents.ts"
import { isTrue, line, listOfValid, oneOf, type Rule, recordIssue } from "./shapeRules.ts"

/** An operation at work: working, waiting for its chat or for the person, or being stopped. */
type OperationLiveState = "working" | "chat" | "person" | "stopping"

/** An operation that ended without doing what it was asked, and why it stays on screen. */
type OperationEndState = "failed" | "rejected" | "answers" | "interrupted" | "action"

type OperationState = OperationLiveState | OperationEndState

/** The operations of an intake step, of a watch that ended and of one item's run that ended. */
const INTAKE_OPERATION = "Intake"
const WATCH_OPERATION = "Watch"
const ITEM_RUN_OPERATION = "Item run"

/** The action that starts an ended operation again, or takes it further. */
interface OperationRetry {
  kind: "repair" | "approve" | "start" | "resume" | "plan" | "check" | "watch"
  label: string
  /** The command's argument: a repair's or an approval's target, the plan of a start or resume, the goal to plan, or `watch`. */
  target: string
}

/** The part of a work card only an operation has. */
interface OperationDetail {
  /** The short name a stop command takes, as `repair-1a2b3c4d`. */
  ref: string
  /** The work's name, as `Repair`. */
  name: string
  /** What it is doing, as the headline says it, as `Repairing`. */
  running: string
  state: OperationState
  /** A repair: it is drawn in the repair's color, among the repairs. */
  repair?: true
  /** It only adds to the block its plan already shows, and is never a block of its own. */
  augments?: true
  /** It gives way to its plan's own block once that plan is admitted or repaired. */
  yields?: true
  /** Its outcome stays on screen, and it reads as interrupted when its process died. */
  keeps?: true
  /** The token of its stop control, while it can be stopped. */
  control?: string
  /** The plans it works on. */
  plans?: string[]
  /** The planning branch it works on. */
  branch?: string
  /** A digest of the request that started it, which tells the next start of the same work. */
  request?: string
  /** Why it ended, or the blocker it works on. */
  cause?: string
  /** What an ended operation says in one sentence: what happened and what to do next. */
  summary?: string
  /** What it asked the person and waits for. */
  questions?: string[]
  /** Its newest lines, oldest first. */
  log?: string[]
  /** The role sessions and gates at work. */
  agents?: CardAgent[]
  retry?: OperationRetry
  /** Approving its planning batch would be refused as things stand. */
  approvalRefused?: true
}

const LIVE_STATES: readonly OperationLiveState[] = ["working", "chat", "person", "stopping"]
const END_STATES: readonly OperationEndState[] = [
  "failed",
  "rejected",
  "answers",
  "interrupted",
  "action",
]

/** Longest name, ref, slug or branch of an operation. */
const MAX_OPERATION_NAME_CHARACTERS = 200
/** Longest cause, question, log line or command argument. */
const MAX_OPERATION_TEXT_CHARACTERS = 400
/** Longest argument of the action that starts an operation again: a planning's whole goal. */
const MAX_RETRY_TARGET_CHARACTERS = 4000
/** Most plans one operation names. */
const MAX_OPERATION_PLANS = 128
/** Most questions, and most log lines, one card keeps. */
const MAX_OPERATION_LINES = 8
/** Characters of a request's digest. */
const MAX_REQUEST_DIGEST_CHARACTERS = 64

const name = line(MAX_OPERATION_NAME_CHARACTERS)
const text = line(MAX_OPERATION_TEXT_CHARACTERS)

const RETRY_RULES: readonly Rule[] = [
  {
    key: "kind",
    required: true,
    valid: oneOf(["repair", "approve", "start", "resume", "plan", "check", "watch"]),
    expected: "an action kind",
  },
  { key: "label", required: true, valid: name, expected: "a line" },
  {
    key: "target",
    required: true,
    valid: line(MAX_RETRY_TARGET_CHARACTERS),
    expected: "a command argument",
  },
]

const DETAIL_RULES: readonly Rule[] = [
  { key: "ref", required: true, valid: name, expected: "a name" },
  { key: "name", required: true, valid: name, expected: "a line" },
  { key: "running", required: true, valid: name, expected: "a line" },
  {
    key: "state",
    required: true,
    valid: oneOf([...LIVE_STATES, ...END_STATES]),
    expected: "an operation state",
  },
  { key: "repair", required: false, valid: isTrue, expected: "true" },
  { key: "augments", required: false, valid: isTrue, expected: "true" },
  { key: "yields", required: false, valid: isTrue, expected: "true" },
  { key: "keeps", required: false, valid: isTrue, expected: "true" },
  { key: "control", required: false, valid: name, expected: "a token" },
  {
    key: "plans",
    required: false,
    valid: listOfValid(MAX_OPERATION_PLANS, name),
    expected: "a list of plans",
  },
  { key: "branch", required: false, valid: name, expected: "a branch" },
  {
    key: "request",
    required: false,
    valid: line(MAX_REQUEST_DIGEST_CHARACTERS),
    expected: "a digest",
  },
  { key: "cause", required: false, valid: text, expected: "a line" },
  { key: "summary", required: false, valid: text, expected: "a line" },
  {
    key: "questions",
    required: false,
    valid: listOfValid(MAX_OPERATION_LINES, text),
    expected: "a list of lines",
  },
  {
    key: "log",
    required: false,
    valid: listOfValid(MAX_OPERATION_LINES, text),
    expected: "a list of lines",
  },
  { key: "agents", required: false, valid: isCardAgents, expected: "a list of agents" },
  { key: "retry", required: false, valid: (value) => !retryIssue(value), expected: "an action" },
  { key: "approvalRefused", required: false, valid: isTrue, expected: "true" },
]

function retryIssue(value: unknown): string | undefined {
  return recordIssue(value, RETRY_RULES, "work card.operation.retry")
}

/** Why `value` is not a sound {@link OperationDetail}, or undefined when it is one. */
function operationIssue(value: unknown): string | undefined {
  return recordIssue(value, DETAIL_RULES, "work card.operation")
}

/** Whether an operation in `state` ended. */
function operationEnded(state: OperationState): state is OperationEndState {
  return (END_STATES as readonly OperationState[]).includes(state)
}

export type {
  OperationDetail,
  OperationEndState,
  OperationLiveState,
  OperationRetry,
  OperationState,
}
export {
  INTAKE_OPERATION,
  ITEM_RUN_OPERATION,
  MAX_OPERATION_LINES,
  MAX_OPERATION_PLANS,
  MAX_OPERATION_TEXT_CHARACTERS,
  MAX_RETRY_TARGET_CHARACTERS,
  operationEnded,
  operationIssue,
  WATCH_OPERATION,
}

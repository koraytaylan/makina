/** The card of an operation as its owner writes it: at its start, with each change and at its end. */
import { printableStart } from "./excerpt.ts"
import {
  MAX_OPERATION_LINES,
  MAX_OPERATION_PLANS,
  MAX_OPERATION_TEXT_CHARACTERS,
  MAX_RETRY_TARGET_CHARACTERS,
  type OperationDetail,
  type OperationEndState,
  type OperationRetry,
  type OperationState,
} from "./operationShape.ts"
import { sha256Hex } from "./sha256.ts"
import {
  MAX_WORK_NOTE_CHARACTERS,
  MAX_WORK_STAGE_CHARACTERS,
  MAX_WORK_TEXT_CHARACTERS,
  type WorkCard,
} from "./workCardShape.ts"
import { workCardWriter } from "./workCards.ts"

/** The id of an operation's card is this and its ref. */
const OPERATION_CARD_PREFIX = "operation:"
/** Hex characters of the digest of a request. */
const DIGEST_CHARACTERS = 32

/** What an operation is when it starts. */
interface OperationStart {
  /** The work's name, as `Repair`. */
  readonly name: string
  /** What it is doing, as the headline says it, as `Repairing`. */
  readonly running: string
  readonly title: string
  readonly note: string
  readonly stage?: string
  readonly repair?: boolean
  /** It only adds to the block its plan already shows, as an automatic repair's does. */
  readonly augments?: boolean
  /** It gives way to its plan's own block once that plan is admitted or repaired. */
  readonly yields?: boolean
  /** Whether its outcome stays on screen; an automatic step another block reports keeps none. */
  readonly keeps?: boolean
  /** Whether a person can stop it on its own. */
  readonly stoppable?: boolean
  /** A digest of this tells the next start of the same work. */
  readonly request?: string
  readonly plans?: readonly string[]
  readonly branch?: string
  /** The key of the tracker item it works on. */
  readonly item?: string
  readonly cause?: string
  /** It begins by waiting for a person, so its first card already says so. */
  readonly person?: boolean
  /** The action offered when its process dies before it settles. */
  readonly retry?: OperationRetry
}

/** How an operation that did not do what it was asked ended. */
interface OperationOutcome {
  readonly state: OperationEndState
  readonly cause?: string
  readonly questions?: readonly string[]
  readonly retry?: OperationRetry
  readonly approvalRefused?: boolean
  /** One sentence on what happened and what to do next; the cause says the rest. */
  readonly summary?: string
}

/** `text` on one printable line of at most `limit` characters. */
function bounded(text: string, limit = MAX_OPERATION_TEXT_CHARACTERS): string {
  return printableStart(text.replaceAll(/\s+/gu, " ").trim(), limit)
}

function detailWith(card: WorkCard, change: Partial<OperationDetail>): OperationDetail {
  return { ...(card.operation as OperationDetail), ...change }
}

function subjectDetail(subjects: {
  plans?: readonly string[]
  branch?: string
}): Partial<OperationDetail> {
  return {
    ...(subjects.plans !== undefined &&
      subjects.plans.length > 0 && { plans: subjects.plans.slice(0, MAX_OPERATION_PLANS) }),
    ...(subjects.branch !== undefined && { branch: subjects.branch }),
  }
}

/** A retry as a field to spread into a card, or nothing when its argument is too long to keep. */
function retryDetail(retry: OperationRetry | undefined): Partial<OperationDetail> {
  if (retry === undefined || retry.target.length > MAX_RETRY_TARGET_CHARACTERS) {
    return {}
  }
  return { retry }
}

function newCard(ref: string, start: OperationStart, control: string | undefined): WorkCard {
  const now = Date.now()
  const { plans, branch } = start
  let request: string | undefined
  if (start.request !== undefined) {
    request = sha256Hex(start.request).slice(0, DIGEST_CHARACTERS)
  }
  let state: OperationState = "working"
  if (start.person === true) {
    state = "person"
  }
  return {
    id: `${OPERATION_CARD_PREFIX}${ref}`,
    kind: "operation",
    ...(start.item !== undefined && { item: start.item }),
    title: bounded(start.title, MAX_WORK_TEXT_CHARACTERS) || start.name,
    stage: bounded(start.stage ?? "setup", MAX_WORK_STAGE_CHARACTERS),
    note: bounded(start.note, MAX_WORK_NOTE_CHARACTERS),
    startedAt: now,
    updatedAt: now,
    rows: [],
    writer: workCardWriter(),
    operation: {
      ref,
      name: start.name,
      running: start.running,
      state,
      ...(start.repair === true && { repair: true }),
      ...(start.augments === true && { augments: true }),
      ...(start.yields === true && { yields: true }),
      ...(start.keeps !== false && { keeps: true }),
      ...(control !== undefined && { control }),
      ...(request !== undefined && { request }),
      ...(start.cause !== undefined && { cause: bounded(start.cause) }),
      ...subjectDetail({ plans, branch }),
      ...retryDetail(start.retry),
    },
  }
}

/** The end of a card: its outcome, with the stop control gone. */
function endedCard(card: WorkCard, outcome: OperationOutcome): WorkCard {
  const { control: _, retry: __, ...detail } = card.operation as OperationDetail
  const ended: OperationDetail = {
    ...detail,
    state: outcome.state,
    ...(outcome.cause !== undefined && { cause: bounded(outcome.cause) }),
    ...(outcome.questions !== undefined && {
      questions: outcome.questions.slice(0, MAX_OPERATION_LINES).map((line) => bounded(line)),
    }),
    ...retryDetail(outcome.retry),
    ...(outcome.summary !== undefined && { summary: bounded(outcome.summary) }),
    ...(outcome.approvalRefused === true && { approvalRefused: true }),
  }
  return { ...card, operation: ended }
}

export type { OperationOutcome, OperationStart }
export { bounded, detailWith, endedCard, newCard, retryDetail, subjectDetail }

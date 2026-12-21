/**
 * The one way any long work outside a run puts itself on the Now view. Its owner starts an operation
 * the moment it accepts the work, says what it is doing as it goes, and settles it: with nothing when
 * the work did what it was asked, or a person stopped it, and with the outcome when it did not, which
 * then stays on screen until the same work starts again. An operation a person can stop registers a
 * stop control, which the kill switches, `/makina-stop-plan` and the view's stop button reach from any
 * process; the request aborts `stopped`. Reporting never changes the work: nothing here throws.
 */
import { type AgentReport, type CardAgent, withAgent } from "./cardAgents.ts"
import { errorMessage } from "./errorMessage.ts"
import { printableStart } from "./excerpt.ts"
import { journalFailure } from "./journal.ts"
import { supersede } from "./operationRecords.ts"
import {
  MAX_OPERATION_LINES,
  MAX_OPERATION_PLANS,
  MAX_OPERATION_TEXT_CHARACTERS,
  type OperationDetail,
  type OperationEndState,
  type OperationLiveState,
  type OperationRetry,
} from "./operationShape.ts"
import { operationControl } from "./operationStop.ts"
import { sha256Hex } from "./sha256.ts"
import { type WorkCardLine, workCardLine } from "./workCardLine.ts"
import {
  MAX_WORK_NOTE_CHARACTERS,
  MAX_WORK_STAGE_CHARACTERS,
  MAX_WORK_TEXT_CHARACTERS,
  type WorkCard,
} from "./workCardShape.ts"
import { workCardWriter } from "./workCards.ts"

/** The id of an operation's card is this and its ref. */
const OPERATION_CARD_PREFIX = "operation:"
/** Hex characters of the random part of a ref, and of the digest of a request. */
const REF_CHARACTERS = 8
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
  /** Whether its outcome stays on screen; an automatic step another block reports keeps none. */
  readonly keeps?: boolean
  /** Whether a person can stop it on its own. */
  readonly stoppable?: boolean
  /** A digest of this tells the next start of the same work. */
  readonly request?: string
  readonly plans?: readonly string[]
  readonly branch?: string
  readonly cause?: string
}

/** How an operation that did not do what it was asked ended. */
interface OperationOutcome {
  readonly state: OperationEndState
  readonly cause?: string
  readonly questions?: readonly string[]
  readonly retry?: OperationRetry
  readonly approvalRefused?: boolean
}

/** What an operation is doing now. */
interface OperationChange {
  readonly stage?: string
  readonly note?: string
  readonly model?: string
  readonly state?: OperationLiveState
  /** The blocker it works on now. */
  readonly cause?: string
}

/** The handle the owner of an operation reports through. */
interface Operation {
  readonly ref: string
  /** Aborted when a person asks to stop this operation. */
  readonly stopped: AbortSignal
  /** Look for a stop request now, rather than at the next poll. */
  readonly checkStop: () => Promise<boolean>
  /** Say which plans or planning batch it works on, once known. */
  readonly about: (subjects: { plans?: readonly string[]; branch?: string; title?: string }) => void
  readonly doing: (change: OperationChange) => void
  readonly agent: (report: AgentReport) => void
  readonly log: (line: string) => void
  /** End it: no outcome removes the card. Idempotent: only the first end counts. */
  readonly settle: (outcome?: OperationOutcome) => Promise<void>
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

function newCard(ref: string, start: OperationStart, control: string | undefined): WorkCard {
  const now = Date.now()
  const { plans, branch } = start
  let request: string | undefined
  if (start.request !== undefined) {
    request = sha256Hex(start.request).slice(0, DIGEST_CHARACTERS)
  }
  return {
    id: `${OPERATION_CARD_PREFIX}${ref}`,
    kind: "operation",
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
      state: "working",
      ...(start.repair === true && { repair: true }),
      ...(start.augments === true && { augments: true }),
      ...(start.keeps !== false && { keeps: true }),
      ...(control !== undefined && { control }),
      ...(request !== undefined && { request }),
      ...(start.cause !== undefined && { cause: bounded(start.cause) }),
      ...subjectDetail({ plans, branch }),
    },
  }
}

/** The end of a card: its outcome, with the stop control gone. */
function endedCard(card: WorkCard, outcome: OperationOutcome): WorkCard {
  const { control: _, ...detail } = card.operation as OperationDetail
  const ended: OperationDetail = {
    ...detail,
    state: outcome.state,
    ...(outcome.cause !== undefined && { cause: bounded(outcome.cause) }),
    ...(outcome.questions !== undefined && {
      questions: outcome.questions.slice(0, MAX_OPERATION_LINES).map((line) => bounded(line)),
    }),
    ...(outcome.retry !== undefined &&
      outcome.retry.target.length <= MAX_OPERATION_TEXT_CHARACTERS && { retry: outcome.retry }),
    ...(outcome.approvalRefused === true && { approvalRefused: true }),
  }
  return { ...card, operation: ended }
}

function operationHandle(
  root: string,
  ref: string,
  line: WorkCardLine,
  end: {
    stopped: AbortSignal
    checkStop: () => Promise<boolean>
    keeps: boolean
    release: () => Promise<void>
  },
): Operation {
  let settled: Promise<void> | undefined
  // What the card names now, for the supersede a later `about` asks for.
  let current: WorkCard | undefined
  const change = (to: (card: WorkCard) => WorkCard): void => {
    line.update((card) => {
      current = to(card)
      return current
    })
  }
  return {
    ref,
    stopped: end.stopped,
    checkStop: end.checkStop,
    about: (subjects) => {
      change((card) => ({
        ...card,
        ...(subjects.title !== undefined && {
          title: bounded(subjects.title, MAX_WORK_TEXT_CHARACTERS),
        }),
        operation: detailWith(card, subjectDetail(subjects)),
      }))
      if (current !== undefined) {
        supersede(root, current).catch((error: unknown) => journalFailure("operation", error))
      }
    },
    doing: ({ stage, note, model, state, cause }) => {
      change((card) => ({
        ...card,
        ...(stage !== undefined && { stage: bounded(stage, MAX_WORK_STAGE_CHARACTERS) }),
        ...(note !== undefined && { note: bounded(note, MAX_WORK_NOTE_CHARACTERS) }),
        ...(model !== undefined && { model: bounded(model, MAX_WORK_TEXT_CHARACTERS) }),
        // A stop that was asked for stays on screen until the work ends.
        operation: detailWith(card, {
          ...(cause !== undefined && { cause: bounded(cause) }),
          ...(state !== undefined && card.operation?.state !== "stopping" && { state }),
          ...(end.stopped.aborted && { state: "stopping" }),
        }),
      }))
    },
    agent: (report) => {
      change((card) => {
        const agents: readonly CardAgent[] = withAgent(card.operation?.agents ?? [], report)
        return { ...card, operation: detailWith(card, { agents: [...agents] }) }
      })
    },
    log: (text) => {
      const kept = bounded(text)
      if (kept !== "") {
        change((card) => ({
          ...card,
          operation: detailWith(card, {
            log: [...(card.operation?.log ?? []), kept].slice(-MAX_OPERATION_LINES),
          }),
        }))
      }
    },
    settle: (outcome) => {
      settled ??= (async () => {
        if (outcome === undefined || !end.keeps) {
          await line.end()
        } else {
          await line.keep((card) => endedCard(card, outcome))
        }
        await end.release()
      })()
      return settled
    },
  }
}

/** Put a piece of work on the Now view, from now until it is settled. */
async function startOperation(
  root: string,
  start: OperationStart,
  log: (message: string) => void = (message) => journalFailure("operation", new Error(message)),
): Promise<Operation> {
  const ref = `${start.name.toLowerCase().replaceAll(/[^a-z0-9]+/gu, "-")}-${crypto.randomUUID().slice(0, REF_CHARACTERS)}`
  let control: Awaited<ReturnType<typeof operationControl>> | undefined
  if (start.stoppable !== false) {
    control = await operationControl(root, ref, `${start.name} of ${bounded(start.title)}`)
  }
  let token: string | undefined
  if (control !== undefined) {
    token = ref
  }
  const card = newCard(ref, start, token)
  try {
    await supersede(root, card)
  } catch (error) {
    log(`an earlier outcome of ${start.name} could not be removed: ${errorMessage(error)}`)
  }
  const line = workCardLine(card, log)
  line.bind(root)
  const stopped = control?.signal ?? new AbortController().signal
  stopped.addEventListener(
    "abort",
    () => {
      line.update((held) => ({ ...held, operation: detailWith(held, { state: "stopping" }) }))
    },
    { once: true },
  )
  return operationHandle(root, ref, line, {
    stopped,
    checkStop: async () => (await control?.checkStop()) ?? false,
    keeps: start.keeps !== false,
    release: async () => {
      await control?.dispose()
    },
  })
}

export type { Operation, OperationChange, OperationOutcome, OperationStart }
export { startOperation }

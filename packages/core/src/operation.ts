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
import { journalFailure } from "./journal.ts"
import {
  bounded,
  detailWith,
  endedCard,
  newCard,
  type OperationOutcome,
  type OperationStart,
  retryDetail,
  subjectDetail,
} from "./operationCards.ts"
import { supersede } from "./operationRecords.ts"
import {
  MAX_OPERATION_LINES,
  type OperationLiveState,
  type OperationRetry,
} from "./operationShape.ts"
import { operationControl } from "./operationStop.ts"
import { type WorkCardLine, workCardLine } from "./workCardLine.ts"
import {
  MAX_WORK_NOTE_CHARACTERS,
  MAX_WORK_STAGE_CHARACTERS,
  MAX_WORK_TEXT_CHARACTERS,
  type WorkCard,
} from "./workCardShape.ts"

/** Hex characters of the random part of a ref. */
const REF_CHARACTERS = 8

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
  readonly about: (subjects: {
    plans?: readonly string[]
    branch?: string
    title?: string
    retry?: OperationRetry
  }) => void
  readonly doing: (change: OperationChange) => void
  readonly agent: (report: AgentReport) => void
  readonly log: (line: string) => void
  /** End it: no outcome removes the card. Idempotent: only the first end counts. */
  readonly settle: (outcome?: OperationOutcome) => Promise<void>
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
        operation: detailWith(card, {
          ...subjectDetail(subjects),
          ...retryDetail(subjects.retry),
        }),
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
  // On screen before the work it shows begins to change anything.
  await line.written()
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

export type { Operation, OperationChange }
export { startOperation }

/**
 * One reader's turn of a tracker item's reading: a read-only role session in the readers' checkout,
 * judged unchanged once it replied, and the one fresh reader that takes the place of a reader whose
 * reply stayed invalid.
 */
import { errorMessage } from "./errorMessage.ts"
import type { ItemReaderEvent, ItemReadingRequest } from "./itemReadingTypes.ts"
import { EXECUTION_NAMES } from "./itemRecord.ts"
import { assertDiscoveryUnchanged } from "./planningFiles.ts"
import { role } from "./planningRole.ts"
import type { PlanningState } from "./planningState.ts"
import type { PlanningRun } from "./planningTypes.ts"

/** The context every reader runs in. */
interface ReadingContext {
  readonly state: PlanningState
  readonly request: ItemReadingRequest
  readonly run: PlanningRun
}

/** What one reader is asked: its session's title, its prompt and the judgement of its format. */
interface ReaderTurn {
  readonly title: string
  readonly prompt: string
  readonly correct: (reply: string, ask: (prompt: string) => Promise<string>) => Promise<string>
}

/** One reader's reply, with the checkout it read judged unchanged. */
async function readerReply(
  context: ReadingContext,
  directory: string,
  turn: ReaderTurn,
): Promise<string> {
  const { state, run } = context
  const reply = await role(state, context.request.sessionId, run, {
    title: turn.title,
    prompt: turn.prompt,
    directory,
    correctReply: turn.correct,
  })
  try {
    await assertDiscoveryUnchanged(directory, run.record.baseOid)
  } catch (error) {
    throw new Error(`a reader mutated its read-only checkout: ${errorMessage(error)}`, {
      cause: error,
    })
  }
  return reply
}

/**
 * What a reader answered, read by `parse`. A reply that `parse` refuses, after the reader's one
 * format correction, is answered again by one fresh reader in a new session with the same prompt.
 * That reader's refused reply fails the reading, unless `unusable` is given: its value, made of the
 * refusal, is then the answer. Only a refused reply is asked again: a reader that changed its
 * checkout, a stop and a failed session settle at once. `replaced` is told why the first reader was
 * replaced, for the log.
 * @throws {Error} What `parse` refuses in the fresh reader's reply when `unusable` is not given, or
 * what a turn failed with.
 */
async function answered<T, U = never>(
  ask: () => Promise<string>,
  parse: (reply: string) => T | Promise<T>,
  replaced: (cause: string) => void,
  unusable?: (refusal: string) => U,
): Promise<T | U> {
  const first = await ask()
  try {
    return await parse(first)
  } catch (error) {
    // Not a failure yet: the next reader's reply is the one that counts.
    replaced(errorMessage(error))
  }
  const fresh = await ask()
  try {
    return await parse(fresh)
  } catch (error) {
    if (unusable === undefined) {
      throw error
    }
    return unusable(errorMessage(error))
  }
}

/**
 * Tell the request's reader callback `event`. A callback that throws is logged and changes nothing,
 * since what a reader did is reported and never decides the reading.
 */
function reportReader(context: ReadingContext, event: ItemReaderEvent): void {
  try {
    context.request.onReader?.(event)
  } catch (error) {
    context.state.log(`item reading: a reader event was not delivered: ${errorMessage(error)}`)
  }
}

/**
 * What happens when a reader is replaced: the log line, which names the reader by its session's
 * title, and the event that the reader of the task `key` (the item's own reader without one) was.
 */
function replacedReader(
  context: ReadingContext,
  title: string,
  key?: string,
): (cause: string) => void {
  return (cause) => {
    context.state.log(`item reading: ${title} was replaced by a fresh reader: ${cause}`)
    if (key === undefined) {
      reportReader(context, { kind: "reader-replaced" })
    } else {
      reportReader(context, { kind: "reader-replaced", key })
    }
  }
}

/** The check names no reader's check may take: the settings' gates and the record's own. */
function reservedNames(run: PlanningRun): Set<string> {
  return new Set([...run.config.gates.map((gate) => gate.name), ...EXECUTION_NAMES])
}

export type { ReaderTurn, ReadingContext }
export { answered, readerReply, replacedReader, reportReader, reservedNames }

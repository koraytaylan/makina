/**
 * Reading a tracker item: one read-only architect reads the whole item, one per task reads that
 * task, and the host, not a model, writes the item's one plan from what they found. No plan author,
 * packet author or review round runs: the record is validated by the same validators every plan is.
 * A reading that does not end ready leaves no branch, checkout or record behind.
 */

import { errorMessage } from "./errorMessage.ts"
import { excerpt } from "./excerpt.ts"
import { gitCommonDir } from "./gitRepository.ts"
import type { ReadTask } from "./itemQuotation.ts"
import {
  itemQuotationRefusal,
  itemReaderFrame,
  partReaderFrame,
  readTasks,
} from "./itemQuotation.ts"
import { taskBaselineName } from "./itemReadingFields.ts"
import {
  itemReaderCorrectionPrompt,
  itemReaderPrompt,
  partReaderCorrectionPrompt,
  partReaderPrompt,
} from "./itemReadingPrompts.ts"
import { recordReading } from "./itemReadingRecord.ts"
import {
  correctedReply,
  type ItemReply,
  itemReplyIssue,
  type PartReply,
  parseItemReply,
  parsePartReply,
  partReplyIssue,
} from "./itemReadingReply.ts"
import type {
  ItemReading,
  ItemReadingOutcome,
  ItemReadingRequest,
  TaskReading,
} from "./itemReadingTypes.ts"
import { EXECUTION_NAMES } from "./itemRecord.ts"
import { isolatedCheckout, logCheckoutCleanup } from "./lifecycle.ts"
import { operation, prepareRun, releaseRun, withRepositoryGuard } from "./planningDiscover.ts"
import { assertDiscoveryUnchanged } from "./planningFiles.ts"
import { parallel } from "./planningIntegration.ts"
import { role } from "./planningRole.ts"
import type { PlanningState } from "./planningState.ts"
import type { PlanningRun } from "./planningTypes.ts"
import { sessionCheckoutRoot } from "./sessions.ts"

/** Longest key a role's session title names. */
const MAX_TITLE_KEY_CHARACTERS = 40
/** Where the readers' checkout is judged, in the scope a cleanup failure is logged under. */
const READING_SCOPE = "item reading"

/** What the readers found, or the reason one of them declined. */
type Reads =
  | { readonly kind: "read"; readonly reading: ItemReading }
  | { readonly kind: "declined"; readonly cause: string }

/** The context every reader runs in. */
interface ReadingContext {
  readonly state: PlanningState
  readonly request: ItemReadingRequest
  readonly run: PlanningRun
}

/**
 * Read `request.item` and, when its readers find it workable, write and validate its plan on a
 * planning branch. Settles with how the reading ended and never rejects; a reading that does not
 * end `ready` has left nothing behind.
 */
async function runItemReading(
  state: PlanningState,
  request: ItemReadingRequest,
): Promise<ItemReadingOutcome> {
  const { signal, onPhase } = request
  try {
    const outcome = await readWhole(state, request)
    if (outcome.kind !== "ready") {
      onPhase(undefined)
    }
    return outcome
  } catch (error) {
    onPhase(undefined)
    if (signal.aborted || state.lifetime.signal.aborted) {
      return { kind: "stopped", cause: errorMessage(signal.reason ?? state.lifetime.signal.reason) }
    }
    return { kind: "failed", cause: errorMessage(error) }
  }
}

async function readWhole(
  state: PlanningState,
  request: ItemReadingRequest,
): Promise<ItemReadingOutcome> {
  const { sessionId, item, signal } = request
  const refusal = itemQuotationRefusal(item)
  if (refusal !== undefined) {
    throw new Error(`the item cannot be read: ${refusal}`)
  }
  const root = await sessionCheckoutRoot(state.api, sessionId, signal)
  const repositoryKey = await gitCommonDir(root)
  return await withRepositoryGuard(repositoryKey, async () => {
    const run = await prepareRun(state, { sessionId, root, repositoryKey, signal })
    try {
      return await operation(run, signal, () => readAndRecord({ state, request, run }))
    } finally {
      releaseRun(state, sessionId, run)
    }
  })
}

async function readAndRecord(context: ReadingContext): Promise<ItemReadingOutcome> {
  const { state, run } = context
  const { root, baseOid } = run.record
  const reads = await isolatedCheckout(root, baseOid, (directory) => readItem(context, directory), {
    scope: READING_SCOPE,
    onCleanupFailure: logCheckoutCleanup(READING_SCOPE, state.log),
  })
  if (reads.kind === "declined") {
    return reads
  }
  context.request.onPhase({ phase: "recording" })
  return await recordReading(context, reads.reading)
}

/** One reader's reply, with the checkout it read judged unchanged. */
async function readerReply(
  context: ReadingContext,
  directory: string,
  turn: {
    title: string
    prompt: string
    correct: (reply: string, ask: (prompt: string) => Promise<string>) => Promise<string>
  },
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

/** The check names no reader's check may take: the settings' gates and the record's own. */
function reservedNames(run: PlanningRun): Set<string> {
  return new Set([...run.config.gates.map((gate) => gate.name), ...EXECUTION_NAMES])
}

async function readItem(context: ReadingContext, directory: string): Promise<Reads> {
  const { request, run } = context
  const { item, onPhase } = request
  onPhase({ phase: "reading-item" })
  const itemContext = { reserved: reservedNames(run) }
  const reply = await readerReply(context, directory, {
    title: "Architect: reading the item",
    prompt: itemReaderPrompt(itemReaderFrame(item), run.config.gates),
    correct: (text, ask) =>
      correctedReply(text, ask, {
        reader: "item reader",
        issue: (candidate) => itemReplyIssue(candidate, itemContext),
        prompt: itemReaderCorrectionPrompt,
      }),
  })
  const answer = parseItemReply(reply, itemContext)
  if (answer.kind === "rejected") {
    return {
      kind: "declined",
      cause: `the item reader found the item cannot be worked: ${answer.reason}`,
    }
  }
  const tasks = readTasks(item)
  onPhase({ phase: "reading-parts", parts: tasks.length })
  const parts = await readParts(context, directory, { answer, tasks })
  if (parts.kind === "declined") {
    return parts
  }
  return {
    kind: "read",
    reading: {
      toolchains: answer.toolchains,
      setup: answer.setup,
      baseline: answer.baseline,
      checks: answer.checks,
      notes: answer.notes,
      tasks: parts.tasks,
    },
  }
}

/** The names a task's own checks may not take: every check of the item and of the settings. */
function reservedForParts(
  context: ReadingContext,
  answer: Extract<ItemReply, { kind: "reading" }>,
): Set<string> {
  return new Set([
    ...reservedNames(context.run),
    ...[...answer.setup, answer.baseline, ...answer.checks].map((check) => check.name),
    taskBaselineName(answer.baseline.name),
  ])
}

async function readParts(
  context: ReadingContext,
  directory: string,
  reading: { answer: Extract<ItemReply, { kind: "reading" }>; tasks: readonly ReadTask[] },
): Promise<{ kind: "read"; tasks: TaskReading[] } | { kind: "declined"; cause: string }> {
  const { run } = context
  const { answer, tasks } = reading
  const reserved = reservedForParts(context, answer)
  const replies: (Extract<PartReply, { kind: "reading" }> | undefined)[] = tasks.map(
    () => undefined,
  )
  let declined: string | undefined
  try {
    await parallel(
      run,
      tasks.map((task, index) => async () => {
        const reply = await readPart(context, directory, {
          task,
          answer,
          context: {
            keys: tasks.filter((other) => other.key !== task.key).map((other) => other.key),
            reserved,
          },
        })
        if (reply.kind === "rejected") {
          if (!run.controller.signal.aborted) {
            declined ??= `the reader of task ${excerpt(task.key, MAX_TITLE_KEY_CHARACTERS)} found it cannot be worked: ${reply.reason}`
          }
          throw new Error(`the reader of task ${task.key} declined its task`)
        }
        replies[index] = reply
      }),
    )
  } catch (error) {
    if (declined !== undefined) {
      return { kind: "declined", cause: declined }
    }
    throw error
  }
  return {
    kind: "read",
    tasks: tasks.map((task, index) => taskReading(task, replies[index])),
  }
}

function taskReading(
  task: ReadTask,
  reply: Extract<PartReply, { kind: "reading" }> | undefined,
): TaskReading {
  if (reply === undefined) {
    throw new Error(`the reader of task ${task.key} gave no reading`)
  }
  const { touches, checks, dependsOn, role: taskRole, notes } = reply
  return { key: task.key, touches, checks, dependsOn, role: taskRole, notes }
}

async function readPart(
  context: ReadingContext,
  directory: string,
  turn: {
    task: ReadTask
    answer: Extract<ItemReply, { kind: "reading" }>
    context: { keys: readonly string[]; reserved: ReadonlySet<string> }
  },
): Promise<PartReply> {
  const { task, answer, context: partContext } = turn
  const reply = await readerReply(context, directory, {
    title: `Architect: reading task ${excerpt(task.key, MAX_TITLE_KEY_CHARACTERS)}`,
    prompt: partReaderPrompt({ frame: partReaderFrame(context.request.item, task), answer }),
    correct: (text, ask) =>
      correctedReply(text, ask, {
        reader: "part reader",
        issue: (candidate) => partReplyIssue(candidate, partContext),
        prompt: partReaderCorrectionPrompt,
      }),
  })
  return parsePartReply(reply, partContext)
}

export { runItemReading }

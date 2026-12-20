/**
 * The readers of an item's tasks, in rounds. Every task is read by its own reader. A reader that
 * rejects its task leaves it out of the work and stops no other reader. A task that waits for a task
 * left out, by the tracker or by its own reader, is read again by a fresh reader that is told which
 * of them were left out and why. Rereads share a budget across the item.
 */
import { countOf } from "./countText.ts"
import { excerpt } from "./excerpt.ts"
import { shortOid } from "./git.ts"
import { itemKeyName } from "./intakeText.ts"
import { noneWorkedCause, openParts, partReaderFrame, type ReadTask } from "./itemQuotation.ts"
import { checkedPartReply, checkedPartReplyIssue, unusablePartCause } from "./itemReadingChecked.ts"
import { taskBaselineName } from "./itemReadingFields.ts"
import { partReaderCorrectionPrompt, partReaderPrompt } from "./itemReadingPrompts.ts"
import {
  answered,
  type ReadingContext,
  readerReply,
  replacedReader,
  reportReader,
  reservedNames,
} from "./itemReadingReader.ts"
import { correctedReply, type ItemReply, type PartReply } from "./itemReadingReply.ts"
import type { LoginVariables } from "./itemReadingToolchains.ts"
import type { LeftOut, TaskReading } from "./itemReadingTypes.ts"
import { parallel } from "./planningIntegration.ts"
import { REPEAT, repeatSequentially } from "./sequential.ts"
import { dependencyAncestors } from "./taskGraph.ts"

/** Longest key a role's session title names. */
const MAX_TITLE_KEY_CHARACTERS = 40
/** Allow a full second pass plus one more for dependencies discovered during rereads. */
const REREADS_PER_TASK = 2

/** What the item reader chose, which every task reader builds on. */
type ItemChoice = Extract<ItemReply, { kind: "reading" }>
/** A task reader's reading of its task. */
type PartReading = Extract<PartReply, { kind: "reading" }>

/** What the readers of the tasks found. */
type PartsRead =
  | { readonly kind: "read"; readonly tasks: TaskReading[]; readonly left: LeftOut[] }
  | { readonly kind: "declined"; readonly cause: string; readonly left?: LeftOut[] }

/** The readings and the left-out tasks so far, by key, and what every reader is given. */
interface Rounds {
  readonly context: ReadingContext
  readonly directory: string
  readonly answer: ItemChoice
  readonly tasks: readonly ReadTask[]
  /** The login machine every reader's checks are judged against, read once for the reading. */
  readonly variables: LoginVariables
  /** The check names a task's own may not take. */
  readonly reserved: ReadonlySet<string>
  readonly readings: Map<string, PartReading>
  /** Monotonic dependency closure: every key a task ever waited for across rounds. */
  readonly waitedFor: Map<string, Set<string>>
  /** The reason of each task left out. */
  readonly left: Map<string, string>
}

/** The names a task's own checks may not take: every check of the item and of the settings. */
function reservedForParts(context: ReadingContext, answer: ItemChoice): Set<string> {
  return new Set([
    ...reservedNames(context.run),
    ...[...answer.setup, answer.baseline, ...answer.checks].map((check) => check.name),
    taskBaselineName(answer.baseline.name),
  ])
}

/** Whether `task` has waited for `key` according to monotonic dependency closure. */
function waitsFor(
  task: ReadTask,
  waited: ReadonlyMap<string, ReadonlySet<string>>,
  key: string,
): boolean {
  return waited.get(task.key)?.has(key) ?? task.blockedBy.includes(key)
}

/** One reader of one task, as the rounds ask it, told of the tasks it waits for that `known` left out. */
async function readPart(
  rounds: Rounds,
  task: ReadTask,
  known: ReadonlyMap<string, string>,
): Promise<PartReply> {
  const { context, directory, answer, tasks, reserved, waitedFor, variables } = rounds
  const { run, request } = context
  const partContext = {
    keys: tasks
      .filter((other) => other.key !== task.key && !known.has(other.key))
      .map(({ key }) => key),
    reserved,
  }
  const left = tasks
    .filter((other) => known.has(other.key) && waitsFor(task, waitedFor, other.key))
    .map(({ key }) => ({ key, reason: known.get(key) ?? "" }))
  const checkout = { directory, toolchains: answer.toolchains, variables }
  const turn = {
    title: `Architect: reading task ${excerpt(task.key, MAX_TITLE_KEY_CHARACTERS)}`,
    prompt: partReaderPrompt({
      frame: partReaderFrame(request.item, task, [...known.keys()]),
      answer,
      checkout: { commit: shortOid(run.record.baseOid), branch: run.config.baseBranch },
      left,
    }),
    correct: (text: string, ask: (prompt: string) => Promise<string>) =>
      correctedReply(text, ask, {
        reader: "part reader",
        issue: (candidate) => checkedPartReplyIssue(candidate, partContext, checkout),
        prompt: partReaderCorrectionPrompt,
      }),
  }
  return await answered(
    () => readerReply(context, directory, turn),
    (reply) => checkedPartReply(reply, partContext, checkout),
    replacedReader(context, turn.title, task.key),
    (refusal): PartReply => ({ kind: "rejected", reason: unusablePartCause(refusal) }),
  )
}

/** Read one batch against the same omissions, then discard every answer a new omission affected. */
async function readBatch(rounds: Rounds, batch: readonly ReadTask[]): Promise<void> {
  const { context } = rounds
  const known = new Map(rounds.left)
  const leftThisRound: string[] = []
  await parallel(
    context.run,
    batch.map((task) => async () => {
      reportReader(context, { kind: "task-started", key: task.key })
      const reply = await readPart(rounds, task, known)
      if (reply.kind === "rejected") {
        rounds.left.set(task.key, reply.reason)
        leftThisRound.push(task.key)
        reportReader(context, { kind: "task-left", key: task.key, reason: reply.reason })
        return
      }
      rounds.readings.set(task.key, reply)
      const waited = rounds.waitedFor.get(task.key)
      if (waited !== undefined) {
        for (const dep of reply.dependsOn) {
          waited.add(dep)
        }
      }
      reportReader(context, { kind: "task-read", key: task.key, files: reply.touches.length })
    }),
  )
  for (const task of rounds.tasks) {
    if (
      leftThisRound.some((key) => waitsFor(task, rounds.waitedFor, key)) &&
      rounds.readings.delete(task.key)
    ) {
      reportReader(context, { kind: "task-again", key: task.key })
    }
  }
}

/**
 * Let pending prerequisites settle first, including those reached through a task whose answer
 * still stands. Readers can name each other, so members of the same cycle run together.
 */
function rereadBatch(rounds: Rounds, pending: readonly ReadTask[]): ReadTask[] {
  const graph = new Map<string, { dependsOn: string[] }>()
  for (const [key, waited] of rounds.waitedFor) {
    if (!rounds.left.has(key)) {
      graph.set(key, { dependsOn: [...waited] })
    }
  }
  const ancestors = new Map(
    pending.map(({ key }) => [key, dependencyAncestors({ dependsOn: [key] }, graph)]),
  )
  return pending.filter(({ key }) =>
    pending.every(
      ({ key: other }) => !ancestors.get(key)?.has(other) || ancestors.get(other)?.has(key),
    ),
  )
}

/** Reserve a whole batch before starting any of its readers. Never publish a stale or partial reading. */
async function readRounds(rounds: Rounds): Promise<void> {
  const { tasks, context } = rounds
  const { source, item } = context.request
  const limit = tasks.length * REREADS_PER_TASK
  let used = 0
  await readBatch(rounds, tasks)
  await repeatSequentially<void>(async () => {
    const pending = tasks.filter(({ key }) => !(rounds.left.has(key) || rounds.readings.has(key)))
    if (pending.length === 0) {
      return
    }
    const batch = rereadBatch(rounds, pending)
    const name = itemKeyName(source, item)
    if (used + batch.length > limit) {
      throw new Error(
        `${name} has used ${used} of ${limit} task rereads. The next round needs ${batch.length} more. Simplify the dependencies or split the item before trying again`,
      )
    }
    used += batch.length
    reportReader(context, { kind: "item-rereads", used, limit })
    context.state.log(
      `${name}: rereading ${countOf(batch.length, "task")} (${used} of ${limit} task rereads)`,
    )
    await readBatch(rounds, batch)
    return REPEAT
  })
}

function taskReading(task: ReadTask, reading: PartReading | undefined): TaskReading {
  if (reading === undefined) {
    throw new Error(`the reader of task ${task.key} gave no reading`)
  }
  const { touches, checks, dependsOn, role, notes } = reading
  return { key: task.key, touches, checks, dependsOn, role, notes }
}

/** How the rounds ended: the worked tasks with the others left out, or nothing left to work. */
function partsRead(rounds: Rounds): PartsRead {
  const { context, tasks, readings, left } = rounds
  const leftOut = tasks.flatMap(({ key }) => {
    const reason = left.get(key)
    if (reason === undefined) {
      return []
    }
    return [{ key, reason }]
  })
  const worked = tasks.filter((task) => !left.has(task.key))
  if (worked.length > 0) {
    return {
      kind: "read",
      tasks: worked.map((task) => taskReading(task, readings.get(task.key))),
      left: leftOut,
    }
  }
  const [only] = leftOut
  if (only !== undefined && openParts(context.request.item).length === 0) {
    return {
      kind: "declined",
      cause: `the reader of task ${excerpt(only.key, MAX_TITLE_KEY_CHARACTERS)} found it cannot be worked: ${only.reason}`,
    }
  }
  return {
    kind: "declined",
    cause: noneWorkedCause(tasks.length),
    left: leftOut,
  }
}

/**
 * Read every task of the item with its own reader, in rounds, and say which are worked and which
 * are left out. A task's rejection is an ordinary result, and so is a task none of whose readers
 * gave a reply that could be read: it is left out for that. Any other failure of a reader fails the
 * reading and interrupts the others.
 * @throws {Error} When a reader fails or the next batch exceeds the item's reread budget.
 */
async function readParts(
  context: ReadingContext,
  directory: string,
  reading: { answer: ItemChoice; tasks: readonly ReadTask[]; variables: LoginVariables },
): Promise<PartsRead> {
  const { answer, tasks, variables } = reading
  const rounds: Rounds = {
    context,
    directory,
    answer,
    tasks,
    variables,
    reserved: reservedForParts(context, answer),
    readings: new Map(),
    waitedFor: new Map(tasks.map((task) => [task.key, new Set(task.blockedBy)])),
    left: new Map(),
  }
  await readRounds(rounds)
  return partsRead(rounds)
}

export type { PartsRead }
export { REREADS_PER_TASK, readParts }

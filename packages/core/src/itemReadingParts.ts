/**
 * The readers of an item's tasks, in rounds. Every task is read by its own reader. A reader that
 * rejects its task leaves it out of the work and stops no other reader. A task that waits for a task
 * left out, by the tracker or by its own reader, is read again by a fresh reader that is told which
 * of them were left out and why, and so is left out or worked on that answer. The rounds end when one
 * leaves no task out that is not already, which takes at most one round per task.
 */
import { excerpt } from "./excerpt.ts"
import { shortOid } from "./git.ts"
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

/** Longest key a role's session title names. */
const MAX_TITLE_KEY_CHARACTERS = 40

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

/**
 * Reads `pending`, then reads again the worked tasks that wait for a task this round left out; `again`
 * says `pending` is such a re-read. Each reader's start and end is reported as the host decides it.
 */
async function readRounds(
  rounds: Rounds,
  pending: readonly ReadTask[],
  again = false,
): Promise<void> {
  if (pending.length === 0) {
    return
  }
  const { context } = rounds
  const known = new Map(rounds.left)
  const leftThisRound: string[] = []
  await parallel(
    context.run,
    pending.map((task) => async () => {
      if (again) {
        reportReader(context, { kind: "task-again", key: task.key })
      }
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
  await readRounds(
    rounds,
    rounds.tasks.filter(
      (task) =>
        !rounds.left.has(task.key) &&
        leftThisRound.some((key) => waitsFor(task, rounds.waitedFor, key)),
    ),
    true,
  )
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
 * @throws {Error} When a reader fails.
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
  await readRounds(rounds, tasks)
  return partsRead(rounds)
}

export type { PartsRead }
export { readParts }

/**
 * The tasks of one plan as the Now view lists them: each with its position in the plan (`03`) and the
 * tracker sub-item it was read from, the one rule that says which tasks are a card, and the rows of
 * the lists (the plan under approval, what is up next, what is done).
 */
import { countOf } from "./countText.ts"
import type { DashboardPlan, DashboardTask } from "./dashboardTypes.ts"
import { IN_PROGRESS_KEY, IN_REVIEW_KEY } from "./externalKeys.ts"
import { itemSlug } from "./itemRecord.ts"
import { NOW_NOTE_CHARACTERS, NOW_TITLE_CHARACTERS } from "./nowViewBounds.ts"
import type { NowIntake } from "./nowViewInputs.ts"
import { failedRetryNote } from "./nowViewNext.ts"
import { clockOfMs, itemLabel, oneLine, tokensText } from "./nowViewText.ts"
import type { NowAction, NowMark, NowRow } from "./nowViewTypes.ts"
import type { StageCard } from "./stageRecord.ts"
import { canOfferTaskRetry } from "./taskRetryHistory.ts"
import { sumTokens } from "./tokenUsage.ts"

/** Digits of a task's position in its plan. */
const TAG_DIGITS = 2
/** The most finished tasks listed one by one; more are one row. */
const MAX_LISTED_DONE = 3
/** The stages that end a card. */
const ENDED_STAGES: ReadonlySet<string> = new Set(["done", "failed", "stopped"])

/** One task, its position in its plan, and the sub-item it came from when its plan was read from an item. */
interface TaskFact {
  readonly task: DashboardTask
  readonly tag: string
  readonly ref?: string
}

/** The plan whose tasks are listed, and the item they belong to. */
interface TaskScope {
  readonly plan: DashboardPlan
  readonly facts: readonly TaskFact[]
  readonly failed: readonly TaskFact[]
  readonly item?: string
}

/** The scope of `plan`'s tasks, with the item whose record read them when it has one. */
function planScope(
  plan: DashboardPlan,
  owner: Pick<NowIntake, "key" | "parts"> | undefined,
): TaskScope {
  const facts = taskFacts(plan, taskRefs(owner))
  return {
    plan,
    facts,
    failed: facts.filter((fact) => fact.task.status === "failed"),
    ...(owner !== undefined && { item: owner.key }),
  }
}

/** The id of the task a sub-item `key` is read into; a key no record can hold names no task. */
function partTaskId(key: string): string | undefined {
  try {
    return itemSlug(key)
  } catch {
    return undefined
  }
}

/** The sub-item key of each task id the item's record read into a task. */
function taskRefs(record: Pick<NowIntake, "parts"> | undefined): ReadonlyMap<string, string> {
  const refs = new Map<string, string>()
  for (const key of record?.parts ?? []) {
    const id = partTaskId(key)
    if (id !== undefined) {
      refs.set(id, key)
    }
  }
  return refs
}

/** The runnable tasks of `plan`, in the plan's order, each with its position and sub-item. */
function taskFacts(plan: DashboardPlan, refs: ReadonlyMap<string, string>): TaskFact[] {
  return plan.tasks
    .filter((task) => task.gated !== true)
    .map((task, index) => {
      const key = refs.get(task.id)
      return {
        task,
        tag: String(index + 1).padStart(TAG_DIGITS, "0"),
        ...(key !== undefined && { ref: itemLabel(key) }),
      }
    })
}

/** Whether `task` is a card of a live run: at work or in review, or in a stage of its own that has not ended. */
function isWorking(task: DashboardTask, card: StageCard | undefined): boolean {
  if (task.status === IN_PROGRESS_KEY || task.status === IN_REVIEW_KEY) {
    return true
  }
  return (
    card !== undefined &&
    task.status !== "done" &&
    task.status !== "failed" &&
    card.stage !== "queued" &&
    !ENDED_STAGES.has(card.stage)
  )
}

/** The tag of the task named `id`, else the name as it was written. */
function tagOf(scope: TaskScope, id: string): string {
  return scope.facts.find((fact) => fact.task.id === id)?.tag ?? oneLine(id, NOW_NOTE_CHARACTERS)
}

/** `waits on 03`: the tasks `fact` waits for that are not done, or undefined when it waits for none. */
function waitsOn(scope: TaskScope, fact: TaskFact): string | undefined {
  const open = fact.task.dependsOn.filter(
    (id) => scope.facts.find((other) => other.task.id === id)?.task.status !== "done",
  )
  if (open.length === 0) {
    return undefined
  }
  return `waits on ${open.map((id) => tagOf(scope, id)).join(", ")}`
}

/** One task as a row, with the short columns a list shows. */
function taskRow(
  scope: TaskScope,
  fact: TaskFact,
  shape: {
    mark: NowMark
    note?: string
    detail?: string
    clock?: string
    tokens?: string
    actions?: readonly NowAction[]
  },
): NowRow {
  const { task } = fact
  return {
    id: `${scope.plan.slug}/${task.id}`,
    mark: shape.mark,
    label: oneLine(task.title, NOW_TITLE_CHARACTERS),
    tag: fact.tag,
    ...(fact.ref !== undefined && { ref: fact.ref }),
    ...(shape.note !== undefined && { note: shape.note }),
    ...(shape.detail !== undefined && { detail: shape.detail }),
    ...(shape.clock !== undefined && { clock: shape.clock }),
    ...(shape.tokens !== undefined && { tokens: shape.tokens }),
    plan: scope.plan.slug,
    task: task.id,
    ...(scope.item !== undefined && { item: scope.item }),
    actions: shape.actions ?? [],
  }
}

/** The tasks not started and not at work, as rows; a live run says what each waits for, or that it waits for a slot. */
function waitingRows(
  scope: TaskScope,
  working: ReadonlySet<string>,
  live: boolean,
  cards?: Readonly<Record<string, StageCard>>,
): NowRow[] {
  return scope.facts
    .filter(
      (fact) =>
        (fact.task.status === "todo" || fact.task.status === "unknown") &&
        !working.has(fact.task.id),
    )
    .map((fact) => {
      let note = waitsOn(scope, fact)
      if (note === undefined && live) {
        const card = cards?.[fact.task.id]
        note = "waits for a free slot"
        if (card?.stage === "queued" && card.note) {
          note = oneLine(card.note, NOW_NOTE_CHARACTERS)
        }
      }
      return taskRow(scope, fact, { mark: "pending", note })
    })
}

/** The failed tasks first, each marked as the one a repair tries again first, then the tasks not started. */
function afterRepairRows(scope: TaskScope): NowRow[] {
  const failed = scope.facts
    .filter((fact) => fact.task.status === "failed")
    .map((fact) => taskRow(scope, fact, { mark: "failed", note: "tried again first" }))
  return [...failed, ...waitingRows(scope, new Set(), false)]
}

/** The tasks of a plan under approval, each with what it waits for. */
function planRows(scope: TaskScope): NowRow[] {
  return scope.facts.map((fact) => {
    const after = fact.task.dependsOn.map((id) => tagOf(scope, id)).join(", ")
    let note: string | undefined
    if (after !== "") {
      note = `after ${after}`
    }
    return taskRow(scope, fact, { mark: "pending", note })
  })
}

/** The time and tokens a finished task cost. */
function spent(fact: TaskFact): { clock?: string; tokens?: string } {
  let clock: string | undefined
  if (fact.task.elapsedMs !== undefined) {
    clock = clockOfMs(fact.task.elapsedMs)
  }
  return { clock, tokens: tokensText(fact.task.tokens) }
}

/** The one row that stands for every task landed: its count, the time and the tokens of all of them. */
function landedRow(scope: TaskScope, landed: readonly TaskFact[], gatesPassed: boolean): NowRow {
  const { plan } = scope
  let label = `${countOf(landed.length, "task")} landed`
  if (gatesPassed) {
    label = `${label}, final gates passed`
  }
  const elapsed = landed.reduce((sum, fact) => sum + (fact.task.elapsedMs ?? 0), 0)
  let clock: string | undefined
  if (gatesPassed && plan.elapsedMs !== undefined) {
    clock = clockOfMs(plan.elapsedMs)
  } else if (elapsed > 0) {
    clock = clockOfMs(elapsed)
  }
  let tokens = tokensText(plan.tokens)
  if (!gatesPassed) {
    tokens = tokensText(sumTokens(landed.map((fact) => fact.task.tokens)))
  }
  return {
    id: `${plan.slug}/landed`,
    mark: "done",
    label,
    ...(clock !== undefined && { clock }),
    ...(tokens !== undefined && { tokens }),
    plan: plan.slug,
    ...(scope.item !== undefined && { item: scope.item }),
    actions: [],
  }
}

/**
 * The finished tasks: one row each with its time and tokens, or a single row once more than three are
 * done or the run is `past` its tasks. A failed task is never done: see {@link failedRows}.
 */
function doneRows(scope: TaskScope, how: { past: boolean; gatesPassed: boolean }): NowRow[] {
  const landed = scope.facts.filter((fact) => fact.task.status === "done")
  if (landed.length > MAX_LISTED_DONE || (how.past && landed.length > 0)) {
    return [landedRow(scope, landed, how.gatesPassed)]
  }
  return landed.map((fact) => taskRow(scope, fact, { mark: "done", ...spent(fact) }))
}

/**
 * The failed tasks a card does not already name, with their causes and any available retry.
 */
function failedRows(scope: TaskScope, named: string | undefined): NowRow[] {
  return scope.failed
    .filter((fact) => fact.task.id !== named)
    .map((fact) => {
      const cause = scope.plan.checkpoint?.tasks[fact.task.id]?.failureReason
      let detail: string | undefined
      if (cause !== undefined) {
        detail = oneLine(cause, NOW_NOTE_CHARACTERS)
      }
      return taskRow(scope, fact, {
        mark: "failed",
        detail,
        note: failedRetryNote(scope, fact),
        ...spent(fact),
        ...(canOfferTaskRetry(scope.plan, fact.task) && { actions: [retryAction(scope, fact)] }),
      })
    })
}

function retryAction(scope: TaskScope, fact: TaskFact): NowAction {
  return {
    kind: "retry",
    label: `retry ${fact.tag}`,
    primary: false,
    plan: scope.plan.slug,
    task: fact.task.id,
    failedCount: scope.failed.length,
  }
}

/** `03 Usage chart`, a task named as a sentence names it. */
function taskName(fact: TaskFact): string {
  return `${fact.tag} ${oneLine(fact.task.title, NOW_TITLE_CHARACTERS)}`
}

export type { TaskFact, TaskScope }
export {
  afterRepairRows,
  doneRows,
  failedRows,
  isWorking,
  planRows,
  planScope,
  retryAction,
  taskFacts,
  taskName,
  taskRefs,
  waitingRows,
}
